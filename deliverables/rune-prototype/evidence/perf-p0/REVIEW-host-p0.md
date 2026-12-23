# Host P0 独立复核报告（commit `9f954e4`）

- 复核对象：分支 `yanen-bohoon/rune-perf-host`，HEAD `9f954e46e2bec1ea03d9d4f992a32b704c47ddc2`，基线 `605c5f3`；工作区 `/mnt/c/Users/Administrator/orca/workspaces/dsh-io-workbench/rune-perf-host`。
- 复核方式：只读审计 `git show 9f954e4` 与 `git diff 605c5f3 9f954e4`；独立 grep；独立复跑定向测试、全量 `npm test`、编码/架构守卫与 3 个基准；额外用隔离临时目录复现账本问题。未改任何产品/测试代码，未改 Rune。
- 复核结论：**需返工**（阻塞 2 项；另有若干非阻塞建议）。

---

## A. 删除与无残留（硬性要求）

### A1. 删除项逐项核对

| 要求/宣称删除 | 核对结果 | 证据 |
|---|---|---|
| `host/read-backpressure.js` | 已删除，无文件、无导入 | `git ls-tree -r 9f954e4 --name-only \| grep read-backpressure` 只匹配到基准脚本文件名；`grep -rn read-backpressure host app mcp shell client-src scripts` 无实现命中 |
| `test/source-backpressure.test.mjs`、`test/serial-transport-pause.test.mjs` | 已删除，无引用 | `git ls-tree` 无匹配；`git diff --name-status` 为 `D` |
| `scripts/bench-safe-window-release.mjs` | 已删除，无引用 | 同上；docs/scripts 中无残留引用 |
| `serial-session.js` 的 `holdReading/releaseReading/getReadBackpressure/#pauseTransportReading/#resumeTransportReading/#reportReadOverflow/#accountPausedDiscard/#estimateBytesPerSecond/#averageLineBytes/#linesForBytes` 及调用点 | 符号与调用已清空；无 `#readBackpressure`/`#receivedBytes` 等状态 | 全仓 grep 只剩测试否定断言（见下）；`git diff` 中对应删除块完整 |
| `serial-transport.js` 的 `pauseReading/resumeReading/#readingPaused` | 基类与 `SerialPortTransport` 均已删除，`close()` 已无恢复调用 | `grep -rn "pauseReading\|resumeReading\|readingPaused" host app mcp shell client-src scripts` 只命中基准脚本的否定检查 |
| `serial-service.js` 的 `setConsumerBackpressure` | 已删除 | `test/project-isolation.test.mjs:387` 断言 `typeof ... === 'undefined'` |
| `log-archive.js` / `raw-log.js` / `log-persister.js` 的 `onBackpressure/onRawBackpressure/noteStreamLoss` 与回压水位状态 | 均已删除；`PERSIST_QUEUE_HIGH/LOW_WATERMARK_BYTES`、`RAW_QUEUE_HIGH/LOW_WATERMARK_BYTES` 无残留；`RAW_QUEUE_MAX_BYTES`/`MAX_PERSIST_QUEUE_BYTES` 保留且有界 | `host/log-archive.js:119,813-831`；`host/raw-log.js:33,200-240`；`host/log-persister.js:24-68`；grep 无旧常量 |
| `stream.js` 旧 `watermarkPollMs`/`checkWatermark`/`pushBackpressure`/水位轮询 | 已删除，改为每连接有界待发队列；`registerSerialLogStream` 只收 `flushPollMs` | `host/stream.js:16-28,172-564`；grep 无旧符号 |

**全仓 grep（生产目录 `host/ app/ mcp/ shell/ client-src/ scripts/`，排除 evidence 与测试否定断言）**：旧符号唯一命中是 `scripts/bench-serial-read-backpressure.mjs:148,220` 的 `peer.pauseReading === undefined` / `sessionHoldReading === undefined` 否定检查；`host/ssh-terminal-stream.js` 与 `client-src/lib/model-normalizers.js:151` 的 `backpressure` 是独立的 SSH/终端 Electron 桥路径（未在本次范围，不属旧串口链）。其余旧符号命中全在 `test/*.test.mjs` 的否定断言：`test/consumer-isolation.test.mjs:305-306`、`test/log-persist.test.mjs:439-440,1925-1926`、`test/project-isolation.test.mjs:387`、`test/raw-bytes.test.mjs:771-772`。

**残留（非阻塞，但属硬性要求的“无旧入口/死状态/过期注释”清理项）**：
- `demo/agent-loop/rig.mjs:5,85,145-151,175` 仍保留 `pauseReading()`/`resumeReading()` 与 `#paused` 死状态；`SerialSession` 已不再调用，属于旧语义残留（demo 不在生产扫描目录，但仍是旧 API/无用状态）。
- 过期注释：`host/dropped-ledger.js:5-6,96` 仍写“暂停期间溢出、暂停中被清空”；`host/raw-log.js:270` 的 `dispose()` 注释仍写“放开读取”；`scripts/bench-stream-backpressure.mjs:136` 仍写旧口径“0.65 MB/s 这档约 12.9 s 触顶”；`README.md:320` 仍写“data/stats 全被同一个闸门丢掉”；`test/dropped-ledger.test.mjs:143` 测试名仍为“暂停溢出与暂停中清空”。这些不影响运行，但应一并清理。

**无旧逻辑套层/并存**：`host/stream.js` 只有一套每连接 `pending` 实现；`SerialSession` 只有一套先落盘→环形缓冲→合帧/发送路径；`SessionLogWriter`/`RawLogWriter` 没有保留旧回压分支或切换开关。`serial-session.js` 的 `#emit`（`host/serial-session.js:2012-2020`）对每个 listener 单独 try/catch，`#handleData`（`1341-1348`）→ `#appendRaw`（`1350-1358`）→ `#appendLines`（`1828-1861`）全同步、无 await、无调用任何传输暂停方法；`host/stream.js:233-530` 只操作本连接 pending 与 `ws.bufferedAmount`，不引用 session/transport。

### A2. 旧测试契约迁移核查

- `test/source-backpressure.test.mjs`（1200 行、17 条）：
  - 16 条是旧暂停/水位/安全窗口/溢出估算/暂停中关闭·烧录·丢端口/暂停状态跨会话重开契约，随功能删除属合理删除；
  - **`source-backpressure.test.mjs:1157`「一帧最多 2000 行 / 256 KiB，单个 chunk 一次一万行也一样」被删后没有等价迁移**：现有 `test/serial-session.test.mjs:233-260` 只覆盖 5000 次单行 `emitData` 的 2000 行上限，没有覆盖 256 KiB 字节上限，也没有覆盖单个 chunk 一次 10000 行在 `splitDataFrame` 中的切分。属回归测试迁移缺口（非阻塞，建议补回）。
  - **`source-backpressure.test.mjs:541`「按会话隔离」与多订阅者隔离没有直接新用例**：新 `lifecycle/stream` 测试均为单连接单会话；实现结构上是每连接闭包状态（`host/stream.js:233-282`）且 `#emit` 逐个 listener 隔离，但没有专门回归用例覆盖“一个慢连接不影响另一个订阅者/另一个会话”。
- `test/serial-transport-pause.test.mjs`（2 条）：`pauseReading/resumeReading` 语义随接口删除；`close()` 的 PurgeComm 丢弃行为仍由未改动的 `test/serial-transport-close.test.mjs` 全面覆盖（含 `PurgeComm` 回退、超时降级），迁移可接受。
- `test/dropped-ledger.test.mjs`（-85 行）：删除的 2 条是“暂停溢出/暂停中关闭”旧现象用例；其余 `DroppedLineLedger` 单元断言保留；新 `test/consumer-isolation.test.mjs:592-633` 覆盖有界环的 archived/dropped 口径，可接受。测试名 `:143` 仍提“暂停”。
- `test/stream-backpressure.test.mjs`：4 条旧用例改写为 4 条新用例，覆盖合帧/行裁剪/字节裁剪/控制帧与快照上限/正常速率字段与帧数，且新用例断言客户端按 `streamLines` 算出的缺口与 `streamDroppedLines` 严格相等；旧“停摆时快照始终穿透”语义已由新设计取代，合理。
- `test/raw-bytes.test.mjs`：`noteStreamLoss` 用例替换为 `maxQueueBytes` 硬上限 gap 用例（`:796-823`），正常慢盘隔离用例（`:759-794`）保留并加强；可接受。
- `test/log-persist.test.mjs` / `test/log-durability.test.mjs` / `test/project-isolation.test.mjs`：仅移除旧回压断言/假传输暂停方法，补了“旧入口不存在”否定断言；`test/log-persist.test.mjs:1651-1689,1738-1809` 等既有队列硬上限/总账测试保留；未见放宽既有守卫。
- 删除的 `test/consumer-isolation.test.mjs` 关键点：用例 1/3/4 断言较完整；**用例 2（`:425-517`）在写队列恢复、`flush()` 后只断言 `after.linesLost === after.linesRejected`（writer 侧），没有断言 `session.getStats().droppedLines` / `persistence.rejectedLines` 与 writer 最终总账一致**，因此漏掉了阻塞问题 B2（见下）。

---

## B. 新实现正确性（读代码核对）

### B3. `host/stream.js` 显示流水线与 Rune 协议

- 常量与每连接状态：`host/stream.js:16-28` 定义 `MAX_DATA_FRAME_LINES=2000`、`MAX_DATA_FRAME_BYTES=256KiB`、socket 高水位 1 MiB、待发 data 8000 行/1 MiB、控制 128 条/256 KiB、轮询 20 ms；状态全部在 `handleUpgrade` 回调闭包内（`:233-282`），连接之间无共享可变状态。`snapshot` 独立只保留最新一份（`:393-413`），替换旧快照计 1 个 dropped frame。
- 合帧与裁剪：慢时 `enqueueData` 计入 `pendingDataLines/Bytes` 后 `trimPendingData` 从最旧 data 条目逐行裁剪（`:330-351`），`dropDataLines` 把已裁位置置 `undefined` 并扣减字节计数（`:308-328`）；`flushPending` 只在 `bufferedAmount < 1 MiB` 时发送，连续 data 合并为 ≤2000 行/≤256 KiB 的帧（`:428-489`），发送后按最后一帧的 `seq/linesTotal` 覆盖 `streamSeq/streamLines`（`:460-466`）。控制帧超限时 `trimPendingControls` 裁最旧（`:353-364`）。
- 清理/异常：`ws close/error → cleanup` 清定时器、pending、退订、release（`:491-506`）；`sendFrame` 异常置 `sendBroken` 并清空本连接队列（`:297-306`），`accept` 外包 try/catch（`:532-543`），不向会话传播。
- 计数一致性：
  - 正常路径：`accept` 对 `data/snapshot/stats` 计 `streamSeq`、仅 `data` 加 `streamLines`（`:45-57,514-530`）；帧型/字段与 605c5f3 一致，不多发帧（测试 `test/stream-backpressure.test.mjs:261-295` 与 `test/consumer-isolation.test.mjs:387-410`）。
  - 裁剪路径：整帧删除计 `streamDroppedFrames`，行删除 `streamLedger.lose` 计 `streamDroppedLines`；部分裁剪与整帧删除都可通过后续帧的 `streamLines` 差值恢复（测试 `stream-backpressure:193-259` 断言 `totalGap === streamDroppedLines`）。
  - 显示丢弃不写会话 `droppedLines/archivedLines`，不产生归档 `dropped` 帧（`consumer-isolation.test.mjs:409-414`）。
- 对照未改动的 Rune 客户端 `deliverables/rune-prototype/app/src/host_source.rs`：
  - `apply_stream_accounting`（`:1402-1424`）只读 `streamDroppedLines`（取 max）与 `streamLines`，用 `delivered_lines` 累计算 deficit → `gap_lines`；不消费 `streamSeq`/`streamDroppedFrames`。
  - `process`（`:1426-1442`）对 `stats` 落入 `_` 分支调用 `apply_stream_accounting(frame, 0)`，因此 Host 把 `stats` 作为 counted 帧并带累计 `streamLines` 与 Rune 兼容（恢复后 stats 心跳也能带出缺口）。
  - `process_snapshot`（`:1444-1498`）把 `received_data_lines` 重置为帧里的 `streamLines`（Host 的 snapshot 不增加 `streamLines`，只增长 `streamSeq`），`process_data`（`:1500-1543`）的行对象没有 Host `seq` 字段时由 Rune 本地递增，不会与 `streamLines` 缺口重复计数。
  - 结论：新 Host 与 605c5f3 Rune 客户端协议兼容；`git diff 605c5f3 9f954e4 -- deliverables/rune-prototype/app/src/` 为 0 行，未改 Rune。
- 非阻塞边缘发现：
  1. `enqueueData` 对 `lines.length === 0` 的 data 帧直接 return（`host/stream.js:366-368`），但 `accept` 已递增 `streamSeq`，该帧不会记入 `streamDroppedFrames`；`SerialSession` 不会产出空 data 帧，当前不可达。
  2. 合并帧使 `streamSeq` 跳号（`:460-466`），而 Electron 客户端 `client-src/model/serial-log-model.js:1624-1643` 用 `lostFrames = seq - prevSeq - 1` 判断 `streamDroppedFrames` 增量是否来自非计数帧（`streamStateStale`）。当一次停摆同时合并了 N 个 data 帧并裁掉少量 `state` 控制帧时，`lostFrames` 被合并帧数抬高，`droppedFrames - prev > lostFrames` 可能为假，从而漏报“状态与错误原因可能不同步”。Rune 不消费该字段；建议补客户端/clients 契约说明或调整 stale 判据（非阻塞）。

### B4. 串口采集隔离

- 采集路径 `SerialSession.#handleData`（`host/serial-session.js:1341-1348`）→ `#appendRaw`（`:1350-1358`，异常吞掉只降级 raw）→ `LineAssembler.push` → `#appendLines`（`:1828-1861`）→ `#persistLines`（`:1310-1339`，writer 同步 `appendLines` 入有界队列，异常兜底）→ `LogRingBuffer.append` → `#queueDataFrame`/`#flushDataFrame`（`:1869-1918`）→ `#emit`（`:2012-2020`）。整条链路没有 await、没有回压等待、没有调用任何传输暂停方法；`#emit` 对每个 listener 单独 try/catch。
- 慢 WS 连接：`listen` 回调只执行有界队列操作；socket 越过 1 MiB 后停止 `send`，队列仅保留 ≤8000 行/1 MiB data + 128 条/256 KiB 控制 + 1 份快照（`host/stream.js:16-28,233-489`）；每连接 20 ms unref 定时器在 `cleanup`/`sendBroken` 时停止（`:284-306,491-501`）。会话环形缓冲、行写队列 8 MiB、raw 写队列 8 MiB、单帧 ≤2000 行/256 KiB 均有界。
- 测试证据：`test/consumer-isolation.test.mjs:269-423`（30,000 行 / 2,460,000 raw 字节，WS `bufferedAmount=2 MiB` 停摆：`transportDeliveredChunks=60`、`sessionTotalLines=30000`、归档 30000 行 accepted=persisted=durable、raw 逐字节一致、Agent 读取 30000 行、显示只送出 8000 行且 22000 缺口显式）通过；`test/stream-backpressure.test.mjs` 4 条通过。

### B5. 落盘队列、账目与错误语义

- `SessionLogWriter`（`host/log-archive.js`）：`MAX_PERSIST_QUEUE_BYTES=8MiB`（`:119`），`appendLines` 队列满时整批拒收并 `#ledger.lose`、首次发 `logs/queue-overflow`（`:813-831`）；`stats()` 提供 accepted/persisted/durable/rejected/lost/queued/maxQueued/inFlight（`:707-733`）；`#reportFailure` 保留 `logs/write-failed`/`logs/target-missing`/`logs/fsync-failed`/`logs/drain-timeout`/`logs/close-failed`/`logs/meta-failed` 路径（`:1336-1350`），`flush()`/`close()` 仍先排空再 sync/写 meta/删租约（`:847-903`）；`#drainLoop` 按 256 KiB 批写并在批边界消费 fsync（`:1049-1110`）。既有日志测试（`test/log-persist.test.mjs`、`test/log-durability.test.mjs`）通过。
- `RawLogWriter`（`host/raw-log.js`）：`RAW_QUEUE_MAX_BYTES=8MiB`（`:33`）；`append` 先推进逻辑 `streamOffset`，队列满整块拒收并 `#recordLoss` 记 `lostBytes/lostChunks/gaps`（`:200-240,327-340`）；写失败 `#fail` 把在途批次和队列都转入丢失，`streamBytes = persistedBytes + queuedBytes + lostBytes`（正常未截断时）成立（`:351-395`）；`close/flush` 排空+同步保持；`stats()` 把废弃的 `backpressured` 换为 `maxQueuedBytes`（`:286-304`）。新 `test/consumer-isolation.test.mjs:519-590` 与 `test/raw-bytes.test.mjs:759-823` 通过，raw 账目核对通过。
- **阻塞问题 B2（行写队列溢出恢复后的总账失真）**：见 D 节详细复现。
- 其他已核对：`host/log-persister.js:24-68` 只转发 `onFailure` 与 writer，不再传回压参数（`test/log-persist.test.mjs:1925-1926` 验证）；`SerialSession.getPersistenceStats()`（`:491-517`）字段保持；raw 失败隔离、每会话上限、崩溃修复测试均通过。

### B6. Agent 读取、烧录/设备丢失/close 语义

- `serial.read`/`serial.read.raw`（`host/actions.js:1199-1290,1401` 起）读会话环形缓冲与 raw 文件/归档，不经过 WS 显示队列；`serial_log wait`/`serial_wait`（`host/agent-tool.js:362-460`）通过 `session.subscribe` 直接订阅会话帧（`#emit` 同步投递），不依赖显示连接；`serial_wait` 在显示慢/落盘慢下仍能收到完整行（`consumer-isolation.test.mjs:361-385`）。
- 烧录挂起/恢复（`host/serial-session.js:564-589,627-673`）、设备丢失（`:962-995`）、`intermittent` presence、`close()`（`:925-952`）路径不再做暂停记账/恢复（旧 `suspend/close/lost-while-paused` 随暂停删除）；`serial-transport-close.test.mjs`、`flash-tool.test.mjs`、`flash-output-bounds.test.mjs`、`intermittent-*` 等通过，close 时 Purge 丢弃语义保留（传输层 `host/serial-transport.js:266-309` 未削弱）。

### B7. 基准与 fixture 改造

- `scripts/bench-serial-read-backpressure.mjs`（541 行重写）：使用真 `SerialSession` + 真 `SerialLogArchive`/`attachLogPersister` + 真 `host/stream.js`，替身为无暂停接口的推送 transport 与按 `bufferedAmount` 停摆的假 WS；检查采集/归档/raw/显示缺口/会话账隔离，口径基本诚实，但改名同文件后已不再是旧暂停时延同指标对比（旧测 19,000 行 @115200 + 驱动容量，新测 30,000 行 + 初始 2 MiB socket 停摆），README 同时列出两套并按“改前/改后”并列，只能作定性对照；新基准没有覆盖慢磁盘场景；`reportedDroppedLines === TOTAL_LINES - deliveredDisplayLines` 等检查有效。非阻塞。
- `scripts/bench-stream-backpressure.mjs`：仅适配高水位文案、路由键 `sessions.list`（与 `client-src`/`test/client-harness.mjs` 一致）、合帧后的累计计数扫描与静默段负载调整；`normalRate` 对照仍有效（复跑 91 帧/637 行/sent 93/notices 0）。
- **阻塞问题 B1（runtime fixtures 不完整适配，破坏既有验收资产）**：见 D 节。

### B8. 边界与守卫

- 未改 `deliverables/rune-prototype/app/src/*.rs`（diff 0 行）；未改 `client.js`/`client-src/**`；`test/architecture.test.mjs`、`test/encoding.test.mjs` 未改动（diff 为空）；未发现放宽既有守卫或凭空改红。修改的测试都是旧暂停语义的删除/否定断言或新隔离用例；其中 B2 用例漏检、10k/256KiB 帧上限用例缺失属于迁移质量问题（见 A2）。

---

## C. 独立复跑验证

环境：WSL2 Linux 6.18.40.1-microsoft-standard-WSL2，Node v24.15.0；隔离临时目录，无真实串口/WS/磁盘、无桌面进程操作。

### C1. 定向 Host 测试（自跑，272/272 通过）

命令：
```bash
node --test --test-isolation=none \
  test/consumer-isolation.test.mjs test/stream-backpressure.test.mjs test/stream.test.mjs \
  test/stream-gap-client.test.mjs test/dropped-ledger-client.test.mjs test/serial-session.test.mjs \
  test/serial-service.test.mjs test/serial-transport-close.test.mjs test/raw-bytes.test.mjs \
  test/log-persist.test.mjs test/log-durability.test.mjs test/dropped-ledger.test.mjs \
  test/agent-tool.test.mjs test/project-isolation.test.mjs test/flash-tool.test.mjs \
  test/flash-output-bounds.test.mjs test/transport-seam.test.mjs
```
结果：`tests 272 / pass 272 / fail 0 / skipped 0 / duration 37.6s`（仓库不存在 `test/log-archive.test.mjs`，其余按实际文件补齐）。新增 `test/consumer-isolation.test.mjs` 4/4、`test/stream-backpressure.test.mjs` 4/4 均通过。

### C2. 全量 `npm test`（自跑）

命令：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）。

本次结果：`tests 2051 / pass 2031 / fail 10 / skipped 10`（耗时约 8 分钟，负载较实现者环境高）。

- 其中 9 条与 `before/baseline-failing-tests.txt` 同名同因：`ensure-electron.test.mjs` 4 条、`host-composition.test.mjs` 2 条、`host-isolation.test.mjs` 1 条（`.p4.sock`）、`intermittent-tools.test.mjs` 1 条、`manifest.test.mjs` 1 条（icon 256 vs 36）；前 7 条亦在 `before/main-527168d-failing-tests.txt` 复现；均与基线失败文件/断言信息一致，未发现本分支新增红。
- 第 10 条 `test/serial-cli-mcp-gaps.test.mjs:498`（`ssh-exec: ... 非法 timeout ...`，期望退出码 1 实得 3）属本次环境/负载下的额外失败：该文件未被本提交修改，单跑 `node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs` 为 **17/17 pass**，断开与分支改动无因果（Exit code 3 是 CLI “宿主不在”路径，疑似高负载下宿主启动超时/竞争）。记录为环境性偶发，不作为新增红判定；实现者证据中该文件未见失败。

### C3. 编码与架构守卫（自跑）

```bash
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
```
结果：`tests 37 / pass 37 / fail 0`（约 88.7s），与 `after/encoding-architecture.txt` 一致。

### C4. 证据抽查与基准自跑

- 核对 `perf-p0/before/`、`after/` 原始输出与 README 数字：`bench-serial-frame-rate`（341 frames/57 fps/376,544 vs 375,888 行/close 2.33 vs 1.24ms）、`bench-stream-backpressure`（before 9,865ms/86,878/71,874/15,004/62；after 1,259ms/24,200/16,954/7,246/29；normalRate 91/637/93/0.08MiB/notices 0；permanentSilence 4,019 vs 3,023ms、6,050 vs 10,200）、consumer-isolation 4/4、relevant-tests 143/143、encoding 37/37、npm-test 2051/2032/9/10、baseline 49/39/9/1、main 42/34/7/1 均与证据一致，基线旧脚本 `pauseCount=2` 与 `FAIL` 行如实保留。
- 发现 2 处小的 README 数字不一致（非阻塞）：README 第 6.2 节内存写 “baseline 6.2 MB → burst 后 31.6 MB”，但 `after/bench-serial-read-backpressure.txt` 实际 `afterBurstHeapMB=30.55`（本次自跑 29.83）；用例 2 描述“拒绝 2000 行/后续批次”，实际测试是每批 1000 行（本次复现首次拒收 1000 行，最终 13,000 接受 / 3,000 拒收）。
- 自跑基准 1：`node scripts/bench-serial-read-backpressure.mjs` → 退出 0；`totalLines 30000`、`rawInputBytes 2460000`、`transportDeliveredBytes 2460000`、`accepted=persisted=durable=30000`、`rejectedLines 0`、`rawLostBytes 0`、`rawGaps 0`、`rawFileMatchesInput true`、`deliveredLines 8000`、`dataFrames 4`、`maxDataFrameLines 2000`、`reportedDroppedLines 22000`、`clientComputedGap 22000`、`reportedDroppedFrames 44`、`sessionDroppedLines 0`、`noPauseApiOnTransport true`、`noHoldApiOnSession true`（与证据一致；heap 29.83 MB）。
- 自跑基准 2：`node scripts/bench-stream-backpressure.mjs` → 退出 0；1,268 ms 到 1 MiB 高水位；`offeredLines 24200`、`deliveredLines 17196`、`hostReported.streamDroppedLines 7004`、`clientComputedGap 7004`、`streamDroppedFrames 28`；`normalRate` 91 frames/637 lines/sent 93/buffered 0.08 MiB/notices 0；`permanentSilence` 3,008 ms 报中断，恢复后 host/client 10,200 相等（与证据同量级，时间差异为负载所致）。
- 自跑 `node scripts/bench-serial-frame-rate.mjs 6 2` → `framesEmitted 341 / framesPerSecond 57 / linesEmitted 377200 / wireBytes 25654400 / closeMs 1.27`，与证据同量级。

---

## D. 结论与问题清单

### 结论：**需返工**（阻塞 2 项）

#### 阻塞 1：runtime-perf / runtime-main-retest / GPU 视口 fixture 适配不完整，既有验收资产无法运行

- 位置：
  - `scripts/runtime-perf/fixture.mjs:59-67` 的 `Device` 已删除 `pending`/`paused` 与 `pauseReading/resumeReading`，但同文件 `:158` 的 `feed` 命令响应仍执行 `queuedChunks: device.pending.length`。
  - `scripts/runtime-main-retest/fixture.mjs:48-57` 同类改动，`:144` 仍 `device.pending.length`。
  - `scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs:88-97`、`:186` 同样。
  - 三份 fixture 的 `stats` 命令 device 对象（`runtime-perf/fixture.mjs:213`、`runtime-main-retest/fixture.mjs:198`、`fixture-log-viewport.mjs:242`）移除了 `queuedChunks`/`paused`，但既有验收脚本仍依赖：`scripts/runtime-perf/run-round.mjs:1019,1061-1062`、`scripts/runtime-main-retest/run-round.mjs:982,1024-1025`、`scripts/runtime-perf/validate.mjs:154,203`、`scripts/runtime-main-retest/validate.mjs:149,198`，以及 `scripts/runtime-gpu-log-viewport/run.mjs:1035`。
- 触发场景/后果：任意一次 `feed` 命令在 `device.feed(...)` 后计算 `device.pending.length` 抛 `TypeError`（`fixture.mjs:158`），fixture 的 `catch` 返回 `{id,error}`，`run-round.mjs:603-610` 将 waiter reject → 每个场景进入 `round.errors`、轮次无效，runtime-perf 与 runtime-main-retest 无法产出证据；即使修复 `feed`，`stats` 返回的 device 没有 `queuedChunks`，`deviceQueueDrainedAtEnd` 恒为 `undefined === 0` → `validate.mjs` 报 `device-queue`。此外，共享 fixture 删除 `pauseReading/resumeReading` 改变了旧源码快照（runtime-perf 默认版本 A/B 是旧 commit）的驱动队列行为，验收口径被改变。
- 违反 spec/要求：任务明确“复用现有脚本与证据”“runtime-perf 套件是既有验收资产”“是否只做契约适配、有无削弱既有证据口径”；硬性验收要求“保留仍有独立用途的功能”和清理不能破坏既有资产。
- 最小修复方向：要么在 fixture 的 `Device` 中恢复 `pending`/`paused`/`pauseReading/resumeReading`（仅 bench harness 兼容，不引入生产代码；旧快照仍可用），或在 `feed`/`stats` 统一返回 `queuedChunks: 0`（及保留 `paused:false` 或同步改 `run-round.mjs`/`validate.mjs`），并同步更新三套脚本与 `fixture-log-viewport` 的派生关系；修完至少跑一遍 runtime-perf smoke 证明 fixture 能完成 feed/stats/validate。

#### 阻塞 2：行写队列溢出后恢复时，会话/诊断总账把已恢复并 durable 的行永久计为“已丢弃”

- 位置：
  - `host/log-archive.js:813-831`（`appendLines` 队列溢出分支）：`onFailure({ code:'logs/queue-overflow', lostLines: Math.max(0, this.#linesAccepted - this.#linesPersisted) + this.#ledger.dropped })`，把“已接受但暂未写出”的队列待写行算进 `lostLines`；
  - `host/serial-session.js:533-557`（`notePersistFailure`）调用 `this.#ledger.notePersistLost(count)`；
  - `host/dropped-ledger.js:106-111`（`notePersistLost`）是单调下限，只增不减；
  - `host/log-archive.js:707-714`（writer `linesLost` 随写盘回落为 `pending + rejected`）、`host/serial-session.js:491-517`（`getPersistenceStats().rejectedLines = ledger.persistLost`）两套口径在恢复后永久分叉。
- 触发场景/后果（独立复现，隔离临时目录，16×1000 行、行体 560 B、`lines.ndjson` 首次 write 挂起后解除）：
  - 挂起期间：`writer.linesAccepted=13000`、`linesPersisted=0`、`linesRejected=3000`、`linesLost=16000`；`session.droppedLines=16000`；首个 `dropped(cause=persist-failed)` 帧 `count=14000,total=14000`；
  - 解除并 `flush()` 后：`writer.linesAccepted=13000`、`linesPersisted=13000`、`linesDurable=13000`、`linesRejected=3000`、`linesLost=3000`；但 `session.getStats().droppedLines=16000`、`getPersistenceStats().rejectedLines=16000`、`session.archivedLines=0`。
  - 即 13,000 行已完整落盘且 durable，却永久被报告为丢失；用户/界面/Agent 读 `droppedLines`/`persistence.rejectedLines` 得到 16,000，而真实丢失只有 3,000（多报 13,000 行）。该路径是本次改造后“磁盘慢/卡住”的正常溢出路径，不是旧设计下需传输层不支持暂停才触发的罕见兜底。
- 违反 spec/要求：P0 目标 2 与验收项 2/4 要求“队列装不下时明确记账（rejected/lost 行数…）通过既有契约（`dropped` / `droppedLines` / `persistence`）显式报告”；实现报告 README 第 7 节也声称“最终总数以 `persistence.lostLines`/`droppedLines` 为准”，但最终总账实际错误；新隔离用例 `test/consumer-isolation.test.mjs:488,504-510` 只断言挂起时 `session.droppedLines === writer.linesLost`、释放后只断言 writer 的 `after.linesLost === after.linesRejected`，没有核对 `session.droppedLines`/`persistence.rejectedLines`，因此漏检。
- 最小修复方向：`logs/queue-overflow` 的 `onFailure.lostLines` 不应把仍可继续落盘的 accepted-pending 行计入会话单调 `persistLost`（只上报已确认拒收量，或把 pending 作为独立的“风险/待写”字段）；只有 `logs/write-failed`/`logs/drain-timeout`/close 失败等确定性丢失才把待写行计入永久丢失；统一 writer `linesLost` 与 session/persistence 的最终口径，并在 `consumer-isolation` 用例 2 释放后断言 `session.getStats().droppedLines === writer.stats().linesRejected === persistence.rejectedLines`、`persistence.persistedLines === persistence.acceptedLines`。

### 非阻塞建议与残留风险

1. **客户端 stale 判据与合帧的交互**：`host/stream.js:460-466` 合并帧以最后条目 `streamSeq` 发送，而 `client-src/model/serial-log-model.js:1624-1643` 用 seq 跳号估算 `lostFrames`；慢消费者同时合帧并裁掉少量非计数控制帧（如 state）时，`streamDroppedFrames` 增量可能不大于被抬高的 `lostFrames`，`streamStateStale` 可能漏报。Rune 端不消费 `streamSeq`/`streamDroppedFrames`，不受影响；建议补客户端测试/调整判据或文档说明。
2. **测试迁移缺口**：补回 `source-backpressure.test.mjs:1157` 的 10,000 行单 chunk / 256 KiB 字节上限回归；增加多订阅者/多会话隔离的端到端用例（一个慢 WS 不影响另一个 WS/会话）；`test/dropped-ledger.test.mjs:143` 测试名去除暂停语义。
3. **旧注释/死状态清理**：`demo/agent-loop/rig.mjs:5,85,145-151,175` 删除 `pauseReading/resumeReading/#paused`；`host/dropped-ledger.js:5-6,96`、`host/raw-log.js:270`、`scripts/bench-stream-backpressure.mjs:136`、`README.md:320` 更新过期表述；`host/serial-session.js:555` 的 `节点日志落盘失败，已停止写盘` 文案在 queue-overflow（写入器仍继续排空）下不准确。
4. **基准/报告数字**：修正 README 6.2 的 heap 31.6 MB→证据 30.55 MB（自跑 29.83）与用例 2 “拒绝 2000 行”与测试 1000 行/批的表述；`bench-serial-read-backpressure.mjs` 重写后不再与旧暂停时延同指标，建议在 README 明确“不同口径、不可直接作数值对比”，必要时补一条慢磁盘（gated write）基准；`README.md:464` 提到的 `persistence.lostLines` 字段实际不存在（`getPersistenceStats` 只有 `rejectedLines`），属基线遗留但与本卡账目强相关，建议一并修正。
5. **未验证项**（与实现报告一致）：未接真实串口/硬件驱动缓冲、真实 WebSocket 网络、真实慢盘/磁盘满、真实 Electron 渲染卡顿；真实 hardware 上“无流控输入不暂停”与归档完整性需真机复验。

---

## 复核用命令摘要

```bash
# 旧符号与删除审计
grep -rnE 'ReadBackpressureGate|PAUSED_READ_CAPACITY_BYTES|READ_SAFE_WINDOW_RELEASE_MS|readBackpressureTransition|getReadBackpressure|releaseReading|holdReading|resumeReading|pauseReading|setConsumerBackpressure|onBackpressure|onRawBackpressure|noteStreamLoss|PERSIST_QUEUE_(HIGH|LOW)_WATERMARK_BYTES|RAW_QUEUE_(HIGH|LOW)_WATERMARK_BYTES|read-paused-overflow|close-while-paused|suspend-while-paused|lost-while-paused|watermarkPollMs|checkWatermark|pushBackpressure|PAUSED_DISCARD_LABELS' host app mcp shell client-src scripts
git ls-tree -r 9f954e4 --name-only | grep -E 'read-backpressure|source-backpressure|serial-transport-pause|bench-safe-window-release'
git diff 605c5f3 9f954e4 -- deliverables/rune-prototype/app/src/ | wc -l   # 0

# 定向/守卫/全量测试（本次实际结果）
node --test --test-isolation=none test/consumer-isolation.test.mjs test/stream-backpressure.test.mjs test/stream.test.mjs test/stream-gap-client.test.mjs test/dropped-ledger-client.test.mjs test/serial-session.test.mjs test/serial-service.test.mjs test/serial-transport-close.test.mjs test/raw-bytes.test.mjs test/log-persist.test.mjs test/log-durability.test.mjs test/dropped-ledger.test.mjs test/agent-tool.test.mjs test/project-isolation.test.mjs test/flash-tool.test.mjs test/flash-output-bounds.test.mjs test/transport-seam.test.mjs
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
npm test
node --test --test-isolation=none test/serial-cli-mcp-gaps.test.mjs   # 单跑 17/17，排除全量中的环境偶发

# 基准自跑
node scripts/bench-serial-read-backpressure.mjs
node scripts/bench-stream-backpressure.mjs
node scripts/bench-serial-frame-rate.mjs 6 2
```
