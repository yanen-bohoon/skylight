# Host P0 返工复核报告（r2，commit `751dac8`）

- 复核对象：分支 `yanen-bohoon/rune-perf-host`，返工提交 `751dac80`（基于复核报告提交 `650fb37`；`650fb37..751dac8` 未改 `REVIEW-host-p0.md`，diff 0 行）；初始实现 `9f954e4`，基线 `605c5f3`。
- 复核范围：按任务 ①–④ 做定点复核：fixture 兼容恢复、队列溢出总账修正、非阻塞项（补测/stale 字段/demo 与注释/README）、复跑测试与守卫。
- 复核方式：读 `git diff 650fb37 751dac8` 与相关源码；独立 grep；独立写临时脚本复现 16×1000 溢出恢复与 write-failed 路径（脚本与临时目录已清理）；独立运行 `node --check`、Device 契约提取测试、定向测试、全量 `npm test`、编码/架构守卫、client 构建一致性 dry-check；核对 `after-rework/` 证据原文。
- 复核结论：**通过**（阻塞问题 0 项；原阻塞 1、阻塞 2 均已修复并有独立验证；遗留非阻塞/未验项见第 5 节）。

---

## 1. 阻塞 1：runtime fixtures 恢复仅 harness 兼容（已解决）

### 1.1 代码核对

- `git diff 605c5f3 751dac8 --stat -- scripts/runtime-perf/fixture.mjs scripts/runtime-main-retest/fixture.mjs scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs`：
  `3 files changed, 6 insertions(+)`，三份文件相对基线各只多 2 行说明注释；`Device` 的 `paused`/`pending`/`pauseReading()`/`resumeReading()`/`feed()` 与基线逐字一致，`feed` 与 `stats` 均恢复 `queuedChunks: device.pending.length` 与 `paused: device.paused`。
- `node --check` 三份 fixture 全部通过（自跑，非只读证据）。
- 自写临时脚本从三份源码提取 `class Device` 做契约测试：初始 `paused=false/pending=[]`、open 后 feed 直通、`pauseReading()` 后 feed 入 `pending` 且不增加 `delivered`、`resumeReading()` 按序冲刷且 `pending` 归零、close 后 feed 不入账、feed/stats 代码块含 `queuedChunks`/`paused`；三份均输出 `Device contract OK`。
- 生产代码仍无暂停接口：`grep -rnE 'pauseReading|resumeReading|holdReading|releaseReading|getReadBackpressure|setConsumerBackpressure|ReadBackpressureGate|noteStreamLoss|onBackpressure|onRawBackpressure|watermarkPollMs|checkWatermark|pushBackpressure' host app mcp shell client-src scripts demo README.md docs` 的命中仅为：
  - `scripts/runtime-perf/fixture.mjs:59,73-74`、`scripts/runtime-main-retest/fixture.mjs:48,62-63`、`scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs:88,102-103`（仅 harness 兼容方法）；
  - `scripts/bench-serial-read-backpressure.mjs:148,220`（`pauseReading === undefined` 否定检查）；
  - 测试否定断言（`test/consumer-isolation.test.mjs:305`、`test/log-persist.test.mjs:440`、`test/raw-bytes.test.mjs:772`、`test/project-isolation.test.mjs:387`）与文档说明已删除；
  - `host/serial-transport.js`、`host/serial-session.js`、`host/serial-service.js` 无任何暂停读取实现。

### 1.2 runtime-perf smoke 证据核对

- 核对已提交原件 `deliverables/rune-prototype/evidence/perf-p0/after-rework/runtime-perf-smoke.txt`：
  - `exitCode: 0`；`validation.ok: True; failures: []`；
  - `round 1 A: ok=True failures=[]`、`round 2 B: ok=True failures=[]`；
  - 六场景（`sustained-concurrent`、`burst-concurrent`、`slow-agent`、`slow-websocket`、`agent-reconnect`、`flash-recovery`）均为 `ok=True failures=[]`、`sessionDevice.queuedChunks=0`、`paused=False`、`deviceQueuedChunks=0`、`deviceQueueDrainedAtEnd=True`、`wsExact=True`、`mcpExact=True`；
  - `suite: validate=0 summarize=0 negatives=0 recompute=0 report=0 manifest=0`。
- 对照 `scripts/runtime-perf/run-round.mjs:1019,1061-1062` 与 `validate.mjs:154,203,277`：`deviceQueueDrainedAtEnd` 要求 `hostStats.device.queuedChunks === 0`，`injectionAccounted` 要求 `deviceDeliveredBytes + deviceQueuedChunks * 80 === bytes`；fixture 恢复后两字段均存在且为 0，`validate` 的 `device-queue`/`persistence-*` 检查可通过。`scripts/runtime-gpu-diagnose/run.mjs` 复用 `runtime-perf/fixture.mjs`，同一修复覆盖。
- 限制如实记录：本次复核未在 WSL 重跑 Electron 桌面 smoke（避免启动桌面 Electron 窗口/进程）；且 `after-rework/runtime-perf-smoke.txt` 是摘要文本，原始 `round.json` 与临时输出目录未随仓库保留，无法独立重算其退出码，只能核对摘要内容与 `run-round`/`validate` 逻辑一致。**`runtime-main-retest` 与 `runtime-gpu-log-viewport` 的完整 Electron 轮次实现者未跑、本次复核也未跑，记为未验**（已核对三份 fixture 的语法、Device 契约与基线 diff）。

---

## 2. 阻塞 2：队列溢出后 pending 不再永久计入丢失（已解决）

### 2.1 代码核对

- `host/log-archive.js:820-833`：`logs/queue-overflow` 的 `onFailure` 改为 `lostLines: this.#ledger.dropped`（已确认拒收量），另附 `pendingLines = Math.max(0, this.#linesAccepted - this.#linesPersisted)`；`stats()`（`:707-717`）新增 `pendingLines`，`linesLost = pending + this.#ledger.dropped` 保留为 writer 风险口径。
- `host/serial-session.js:555-558`：queue-overflow 文案改为「日志写队列已满，新行被明确拒收（已收下的行仍继续排空落盘）」，不再误报「已停止写盘」；`host/dropped-ledger.js:5-6,96-100` 注释同步为确认丢失口径。
- 确定性失败路径仍把 pending 计入永久丢失：
  - `host/log-archive.js:1346-1350`（`#reportFailure`）`lostLines = (accepted - persisted) + ledger.dropped`，经 `onFailure` → `host/log-persister.js:47` → `session.notePersistFailure(failure, failure?.lostLines ?? 0)` → `notePersistLost`；`logs/write-failed`（`:1113`）、`logs/target-missing`（`:1040` 起）、`logs/drain-timeout`（`close()` `:889`、`flush()` 抛错 `:862-867`）、`logs/close-failed`（`:908`）均走此口径。
  - `host/log-archive.js:859-868`（`flush()` 超时 details）仍 `linesLost = pendingLines + ledger.dropped`。
- `host/serial-session.js:491-517`（`getPersistenceStats`）的 `rejectedLines` 仍取 `#ledger.persistLost`（单调地板），不读取 writer 的 `pendingLines`/`linesLost`；生产 UI/Agent 路径不消费 writer `linesLost`（全仓 grep：`getPersistenceStats` 只被测试/bench/runtime fixtures 调用；`client-src` 无 `linesLost`/`pendingLines` 落盘字段消费，`session-view.js` 的 `pendingLines` 是冻结窗口行数，与落盘无关）。`archive-viewer-model.js:12` 的注释仍成立。

### 2.2 独立复现（自写临时脚本，16×1000 行、行体 560 B、`lines.ndjson` 首次 write 挂起）

**挂起期间（16 批全部注入后）：**

| 指标 | 值 |
|---|---|
| writer `linesAccepted` / `linesPersisted` / `linesDurable` | 13000 / 0 / 0 |
| writer `linesRejected` | 3000 |
| writer `pendingLines` | 13000 |
| writer `linesLost` | 16000（pending + rejected 风险口径） |
| session `totalLines` / `droppedLines` / `archivedLines` | 16000 / 3000 / 0 |
| `getPersistenceStats().acceptedLines` / `persistedLines` / `durableLines` / `rejectedLines` | 13000 / 0 / 0 / 3000 |
| 首个 `dropped(cause=persist-failed)` | `count=1000, total=1000, code=logs/queue-overflow`；message 含「继续排空落盘」，不含「已停止写盘」 |
| transport 交付 | 16 chunks / 9,092,240 B（采集未停） |

**释放并 `flush()` 后：**

| 指标 | 值 |
|---|---|
| writer `linesAccepted` / `linesPersisted` / `linesDurable` | 13000 / 13000 / 13000 |
| writer `linesRejected` / `pendingLines` / `linesLost` | 3000 / 0 / 3000 |
| session `totalLines` / `droppedLines` / `archivedLines` | 16000 / 3000 / 0 |
| `getPersistenceStats().acceptedLines` / `persistedLines` / `durableLines` / `rejectedLines` | 13000 / 13000 / 13000 / 3000 |
| 归档文件行数 / 快照行数 | 13000 / 16000 |

校验结果：`sessionDroppedEqWriterRejected=true`、`persistenceRejectedEqWriterRejected=true`、`sessionDroppedEqPersistenceRejected=true`、`acceptedEqPersistedEqDurable13000=true`、`rejectedEq3000=true`、`pendingZero=true`、`lostEqRejected=true`、`persistedEqAccepted=true`。即任务要求的 `session.droppedLines === persistence.rejectedLines === writer.linesRejected === 3000`、`accepted=persisted=durable=13000` 全部成立；修复前该场景恢复后永久停在 16000 的多报问题已消失。

**确定性失败路径独立复现（同 16 批挂起后令首次 write 以 ENOSPC 失败）：**

- writer `failed.code=logs/write-failed`、`linesAccepted=13000`、`linesPersisted=0`、`linesRejected=3000`、`pendingLines=13000`、`linesLost=16000`；
- session `droppedLines=16000`、`getPersistenceStats().rejectedLines=16000`；
- `writerLostEqPendingPlusRejected=true`、`sessionDroppedEqWriterLost=true`、`persistenceRejectedEqWriterLost=true`、`pendingCountedInLost=true`。
- 说明：`getPersistenceStats().failure` 仍停在首次的 `logs/queue-overflow`（`SerialSession.notePersistFailure` 既有「首次失败记录/只播报一次」语义，非本次返工引入）；丢失总账已正确把 pending 计入 16000。见第 5 节残留项。

### 2.3 测试与消费者核对

- `test/consumer-isolation.test.mjs:625-731`（用例 2，16 批）：挂起时断言 `session.droppedLines === writer.linesRejected`、`persistence.rejectedLines === writer.linesRejected`、`linesLost === pendingLines + linesRejected`、`session.droppedLines < linesLost`；恢复后断言 `session.droppedLines === persistence.rejectedLines === writer.linesRejected === 3000`、`accepted=persisted=durable=13000`、`pendingLines=0`、`linesLost=linesRejected`、`persistence.persistedLines === acceptedLines`。
- `test/consumer-isolation.test.mjs:733-808`（新增「队列溢出后恢复（B2 独立复现）」，17 批）：挂起 `accepted=13000/rejected=4000/pending=13000/lost=17000`、`droppedLines=4000`；恢复后 `accepted=persisted=durable=13000`、`rejected=lost=4000`、`droppedLines=rejectedLines=4000`、归档文件 13000 行、快照 17000 行。
- `test/log-persist.test.mjs:1799-1806`：原断言 `persistence.rejectedLines === stats.linesLost` 改为 `=== stats.linesRejected`，并新增 `session.droppedLines === stats.linesRejected`、`linesLost === pendingLines + linesRejected`、`persistence.rejectedLines < linesLost` 三条更严格断言；不是放宽。
- `test/log-durability.test.mjs:465`（write-failed 4 行 `linesLost=4`）、`test/log-persist.test.mjs:1639-1645`（drain-timeout `linesLost >=1`）、`:1814-1843`（flush 超时 details `pendingLines === linesLost === 3`）保持通过，覆盖确定性失败计入丢失。

---

## 3. 非阻塞项返工核对

### 3.1 测试迁移补齐

- `test/serial-session.test.mjs:259-320` 新增「单个 chunk 一次 10000 行按 2000 行 / 256 KiB 硬上限切分」：10000 行单 chunk 断言 `>=5` 帧、每帧 `<=2000` 行且行文本字节 `<=256 KiB`、总行数 10000 与首尾顺序一致；另加 1000 条约 600 B 长行撞 256 KiB 字节上限（`>=3` 帧、每帧 `<=2000` 行且 `<=256 KiB`、总行数 1000、末行正确）。用例自跑通过。
- `test/consumer-isolation.test.mjs:425-620` 新增「多订阅者/多会话隔离」：会话 A 慢 WS（`bufferedAmount=2 MiB`）停摆时，同会话快 WS（12000 行）、另一会话 B 的快 WS（2000 行）、两路直接 `session.subscribe` 订阅者、A/B 归档（`accepted=persisted=durable=100%`、`rejectedLines=0`）均完整；慢连接停摆期间只发过快照，恢复后仅送 8000 行、缺口 4000 与客户端累计算法一致、`streamDroppedControlFrames=0`，A/B 会话 `droppedLines=0`，显示丢弃不污染会话/归档账本。用例自跑通过。

### 3.2 `streamDroppedControlFrames` 与客户端 stale 判据

- `host/stream.js`：
  - `:45-52` 注释说明只计不占 `streamSeq` 的控制帧；`:254-262` 每连接新增 `streamDroppedControlFrames` 并进入 `accountingOf()`；`:367-374` `trimPendingControls` 裁剪 `!entry.counted` 控制帧时递增；`:488-495` 计数帧（data/snapshot/stats）下发该字段。
  - 语义核对：`trimPendingControls` 对 `stats`（counted）只加 `streamDroppedFrames` 不加 control；快照替换（`:414-425`）只加 `streamDroppedFrames`；data 整帧裁掉只加 `streamDroppedFrames`；非计数 `state`/`event`/`error`/`dropped` 被裁才加 `streamDroppedControlFrames`。非计数控制帧本身仍原样发送、不携带该字段（与既有字段口径一致；客户端只在计数帧上消费）。
- `client-src/model/serial-log-model.js:651-655,1141-1148,1632-1652`：`reloadStream` 与初始记录新增 `streamDroppedControlFrames`；新 Host 带该字段时用其累计增量直接置 `streamStateStale`；旧 Host 无字段（`Number(undefined)=NaN`）时退回原 `droppedFrames - prev > lostFrames` 判据；快照重定基与 state 帧清除语义未变。
- 测试：
  - `test/stream-backpressure.test.mjs:297-326`：5 个 data（seq 2..6）合并 1 帧 + 129 条 state 裁 1，断言 `streamSeq=6`、`streamLines=500`、`streamDroppedFrames=1`、`streamDroppedControlFrames=1`、128 条 state 保留，随后 stats 帧 `streamSeq=7` 仍带 control=1。通过。
  - `test/stream-gap-client.test.mjs:358-387`：合帧跳号 + 裁行 500 + 裁控制帧 1，断言 `streamGapLines=500`、`streamStateStale=true`、界面 `dsl-presence-stream-stale` 出现，state 到达后清除。通过。
  - 旧 Host 回退用例（`test/stream-gap-client.test.mjs:288-313`，帧无新字段）保持通过；`test/stream.test.mjs:155-160` 期望帧新增 `streamDroppedControlFrames: 0`。
- 构建一致性：`test/client-src-drift.test.mjs` 通过；独立 dry-check `renderClient(client.js, sources)` 得 `changed: [], exact: true, violations: 0`（`client.js` 与 `client-src` 生成区逐字一致）。`client.js` 改动仅在 `model/serial-log-model` 生成区，与源码 diff 一致。
- Rune 兼容：`git diff 650fb37 751dac8 -- deliverables/rune-prototype/app/src/` 与 `git diff 605c5f3 751dac8 -- deliverables/rune-prototype/app/src/` 均为 0 行；`host_source.rs:1402-1543` 只读 `streamLines/streamDroppedLines`，未知附加字段不影响；合帧仍按 `streamSeq: last.seq, streamLines: last.linesTotal` 与行数组一致（`host/stream.js:460-470`），Rune 的缺口算法与 Host `streamDroppedLines` 仍严格一致。

### 3.3 清理与文档

- `demo/agent-loop/rig.mjs`：删除 `#paused`、`pauseReading()`/`resumeReading()` 与 `emitData` 暂停判断，transport 接缝注释更新；无残留调用。
- 过期注释/测试名：`host/dropped-ledger.js:5-6,96-100`、`host/raw-log.js:270`、`scripts/bench-stream-backpressure.mjs`（闸门→高水位/待发队列）、`test/dropped-ledger.test.mjs:143` 均已更新；`host/serial-session.js:555-558` 按 `code` 区分 queue-overflow 文案。
- `README.md`：字段表改为 5 个新增字段并补 `streamDroppedControlFrames`；stale 判据、`reloadStream` 基线字段、统计口径与 queue-overflow/pending/最终汇总说明更新（原第 464 行 `persistence.lostLines` 已修正为会话 `droppedLines`/`persistence.rejectedLines`/writer `linesRejected`）；`bench-serial-read-backpressure.mjs` 改前/改后口径不可比已写明。
- `evidence/perf-p0/README.md`：6.2 堆值改为 `baselineHeapMB=6.24`、`afterBurstHeapMB=30.55`、`deltaHeapMB=24.31`（并注明复核复跑 29.83 MB）；用例 2 改为 1000 行/批 × 16 批、accepted 13000/rejected 3000；删除不存在的 `persistence.lostLines`；新增「复核返工」章节记录 ①–④ 与验证数字。`audit-grep.txt` 已按新 grep 更新，fixtures 命中单独归类为 harness 兼容。
- 轻微文档瑕疵（非阻塞）：`evidence/perf-p0/README.md:200` 写 `streamDroppedControlFrames`「随所有计数帧（data/snapshot/stats）及其它控制帧下发」，实际非计数控制帧不携带该字段（仅计数帧携带）；根 `README.md` 字段表表述准确，客户端只消费计数帧，不影响功能。

---

## 4. 复跑测试与守卫（本次独立执行）

环境：WSL2 Linux 6.18.40.1-microsoft-standard-WSL2，Node v24.15.0；无真实串口/WS/磁盘，未启动桌面进程。

### 4.1 定向测试（19 文件，286/286 通过）

```bash
node --test --test-isolation=none \
  test/consumer-isolation.test.mjs test/stream-backpressure.test.mjs test/stream.test.mjs \
  test/stream-gap-client.test.mjs test/dropped-ledger-client.test.mjs test/serial-session.test.mjs \
  test/serial-service.test.mjs test/serial-transport-close.test.mjs test/serial-transport.test.mjs \
  test/raw-bytes.test.mjs test/log-persist.test.mjs test/log-durability.test.mjs \
  test/dropped-ledger.test.mjs test/agent-tool.test.mjs test/project-isolation.test.mjs \
  test/flash-tool.test.mjs test/flash-output-bounds.test.mjs test/transport-seam.test.mjs \
  test/client-src-drift.test.mjs
```

结果：`tests 286 / pass 286 / fail 0 / cancelled 0 / skipped 0 / duration 39.8s`。覆盖实现者证据的 13 文件 227/227，并多跑 `client-src-drift`、`serial-transport`、`agent-tool`、`flash-*`、`transport-seam` 等。

### 4.2 全量 `npm test`

命令：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`），耗时 417.3s。

结果：`tests 2056 / pass 2037 / fail 9 / cancelled 0 / skipped 10`（退出码 1，与实现者 `after-rework/npm-test-summary.txt` 完全一致）。

9 条失败均为基线既有红，与 `before/baseline-failing-tests.txt` 同名同因：
- `test/ensure-electron.test.mjs` 4 条（版本一致+二进制在、dist/version 缺失、已装 45.7.0/固定 44.12.2、重装后版本仍不对）；
- `test/host-composition.test.mjs` 2 条（composition: every registered action…、composition: profiles, guard and log settings…）；
- `test/host-isolation.test.mjs` 1 条（createMainHost: 隔离实例照常拿锁…）；
- `test/intermittent-tools.test.mjs` 1 条（serial_session open forwards presence options…）；
- `test/manifest.test.mjs` 1 条（icon.svg is a small, well-formed SVG asset，256 vs 36）。
其中前 7 条亦在 `before/main-527168d-failing-tests.txt` 复现。本次未出现前次复核环境中的 `serial-cli-mcp-gaps.test.mjs` 偶发失败；**无新增红**。

### 4.3 编码/架构守卫

```bash
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs
```

结果：`tests 37 / pass 37 / fail 0 / cancelled 0 / skipped 0 / duration 91.9s`。

### 4.4 断言与死代码检查

- 对比 `650fb37..751dac8` 全部测试改动：只新增用例/字段期望，以及 `test/log-persist.test.mjs:1802` 的语义修正（`=== stats.linesRejected` 并追加三条更严格断言）；`test/dropped-ledger.test.mjs` 仅测试名/注释；`test/stream.test.mjs` 仅新增期望字段；`test/consumer-isolation.test.mjs` 原有断言保留或加强，未见放宽既有断言。
- 未发现新增死代码/未使用分支：`streamDroppedControlFrames` 在 Host、客户端、测试、文档均有使用；`pendingLines` 在 writer stats/onFailure、测试、文档有使用；fixtures 的暂停方法仅为旧 A/B 快照 harness 兼容；demo 死状态已删除。
- 未修改 Rune Rust；未修改 `REVIEW-host-p0.md`（`git diff 650fb37 751dac8 -- deliverables/rune-prototype/evidence/perf-p0/REVIEW-host-p0.md` 为空）；未改其他分支/worktree。

---

## 5. 结论、残留项与未验证边界

### 结论：**通过**（阻塞 0 项）

原两项阻塞均已解决：
1. 三份 runtime fixture 恢复为与基线一致的 Device harness（仅 +2 行注释/文件），生产代码仍无暂停接口；`node --check`、Device 契约、runtime-perf smoke 摘要均符合 `validate valid`/`deviceQueueDrainedAtEnd=true`/六场景无 errors。
2. `logs/queue-overflow` 不再把 accepted-pending 提前写入会话永久丢失；独立 16×1000 复现得到 `session.droppedLines === persistence.rejectedLines === writer.linesRejected === 3000`、`accepted=persisted=durable=13000`；write-failed 路径仍把 pending 计入 16000 永久丢失。

### 非阻塞残留项（不阻塞通过，建议后续顺手处理）

1. 证据 README `deliverables/rune-prototype/evidence/perf-p0/README.md:200` 的「及其它控制帧下发」表述不准确：`streamDroppedControlFrames` 只随计数帧（data/snapshot/stats）下发，非计数控制帧原样发送；建议改为「随所有计数帧下发」。
2. writer `stats().pendingLines` 在确定性失败（write-failed/close/drain-timeout）后仍等于 `accepted - persisted`（失败行本身），README 中「仍可继续落盘的待写/在途量」只适用于未失败状态；`linesLost` 与 session `persistence.rejectedLines` 已正确包含这些行，无生产消费者误用，但建议文档注明失败态语义。
3. 队列溢出后再发生确定性写失败时，`getPersistenceStats().failure` 仍保留首次 `logs/queue-overflow` 的 code/message（`SerialSession.notePersistFailure` 既有「首次失败记录、只播报一次」语义，非本次返工引入）；此时 pending 已被计入丢失，但 failure 文案仍称「继续排空落盘」。可作为后续统一失败语义项。
4. 复核未重跑 Electron 桌面 smoke（避免启动桌面 Electron 进程）；`after-rework/runtime-perf-smoke.txt` 为摘要文本，原始 `round.json`/输出目录未保留，其退出码只能按摘要核对；`runtime-main-retest` 与 `runtime-gpu-log-viewport` 完整 Electron 轮次未跑（实现者与复核均未跑），如实记为未验。
5. 真实串口硬件/驱动缓冲、真实 WebSocket 网络、真实慢盘/磁盘满、真实 Electron 渲染卡顿均未验证，仍为模拟环境结论。

---

## 复核用命令摘要

```bash
git show --stat 751dac8
git diff 650fb37 751dac8 -- host/ client-src/ client.js demo/ scripts/ test/ README.md
git diff 605c5f3 751dac8 --stat -- scripts/runtime-perf/fixture.mjs scripts/runtime-main-retest/fixture.mjs scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs
git diff 605c5f3 751dac8 -- deliverables/rune-prototype/app/src/ | wc -l   # 0
node --check scripts/runtime-perf/fixture.mjs
node --check scripts/runtime-main-retest/fixture.mjs
node --check scripts/runtime-gpu-log-viewport/fixture-log-viewport.mjs
# Device 契约（临时脚本提取 class Device 验证 open/feed/pauseReading/pending/resumeReading/close）
# B2 独立复现（临时脚本 16×1000 行 gated write：挂起→释放 flush；以及 ENOSPC 确定性失败）
node --test --test-isolation=none <19 个定向测试文件>                 # 286/286
node --test --test-isolation=none test/encoding.test.mjs test/architecture.test.mjs   # 37/37
npm test                                                               # 2056/2037/9/10
node --input-type=module -e '<renderClient dry-check>'                 # changed=[], exact=true, violations=0
```
