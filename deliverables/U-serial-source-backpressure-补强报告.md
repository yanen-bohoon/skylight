# U-serial-source-backpressure 补强报告（评审 3 条必修 + 第三轮「静默零」）

> 对应评审报告：`U-serial-source-backpressure-评审报告.md`（0 阻断 / 3 应修 / 5 建议 / 5 备注）
> 本报告覆盖：必修 1（暂停中断开的静默 purge）、必修 2（两条生产链路零用例）、必修 3（「不丢」证据不够严密），外加顺手闭环的 3 条 S3/S4；**§0 是最近一轮（第三轮）的「静默零 + 另两条 purge 路径」，§1–§8 是第一、二轮的记录。**
> 分支 / 基线不变：`yanen-bohoon/source-backpressure` @ `025b8b5`；未动 `client-src/**`、水位（1 MiB / 256 KiB）与回滞、8 MiB 闸门、33 ms 合帧；未碰真实设备、未关桌面端。

---

## 0. 第三轮返修：`max(0, …)` 静默零 + 另两条 purge 路径（本次交付）

### 0.1 必修：估算为 0 时不再静默

评审用 **32 KiB 在途原始字节**复现：暂停期间已有在途字节、`bytesRead ≥ 估算到达量` → `max(0, …)` 把估算压成 0 → 函数直接 `return` → **一条记账帧都不发**（真的清了字节，却报 0，连「清了但不知道多少」都没说）。

**新语义**：`#accountPausedClose()` 改成 `#accountPausedDiscard(cause)`，**只要发生丢弃就一定发帧**，用新字段 `quantity` 分两档：

| `quantity` | 触发条件 | `estimatedBytes` | `count` | 文案 |
| --- | --- | --- | --- | --- |
| `estimated` | 估算字节 > 0 | 正数 | `ceil(bytes ÷ 实测平均行长)` | 「驱动里约 N 字节（约 M 行）未读出即被丢弃」 |
| `unknown` | 估算字节 = 0（被在途读取吃掉） | **`null`** | **1**（至少 1 行） | 「驱动/流缓冲里可能还有未读出的字节，但数量未知（估算到达量 X B ≤ 暂停期间已读 Y B，操作系统的驱动队列长度不透出），按至少 1 行记账」 |

**为什么选「数量未知」而不是「至少 N 字节」**：

- 「至少 N 字节」需要一个**可确认**的下界。用户态拿不到驱动队列长度，`max(0, …) = 0` 只说明「按吞吐估的到达量已经被暂停期间的在途读取覆盖」，**推不出「驱动里一个字节都没有」**。硬给一个 N 就是编数——比静默好，但仍然是假精度，而这轮评审要消灭的正是「假信息」。
- 所以选「数量未知」这一档：`quantity: 'unknown'` + `estimatedBytes: null`，任何审计者一眼能分辨「这不是一个数」，而不是把 1 当成量级。
- `estimated: true` 保留（它只声明「不是实测值」，与 `quantity` 正交）；`count: 1` 是**下限标记**——`dropped` 帧的 `count` 是客户端「已丢弃 N 行」横幅与丢行总账的最小下限，报 0 等于回到静默（横幅不亮、总账不动）。真正的语义在 `quantity`/`estimatedBytes` 两个字段里。

**32 KiB 在途场景的实测帧序与数值**（probe 原样输出，`close()` 之前暂停、之后打印）：

```json
{
  "frameOrder": ["dropped:close-while-paused", "data", "state:disconnected"],
  "purgeFrame": {
    "type": "dropped", "count": 1, "total": 1,
    "cause": "close-while-paused", "estimated": true, "quantity": "unknown",
    "pausedMs": 1, "estimatedBytes": null,
    "bytesPerSecond": 11520, "averageLineBytes": 64.99,
    "message": "暂停中关闭会话：驱动/流缓冲里可能还有未读出的字节，但数量未知（估算到达量 12 B ≤ 暂停期间已读 32768 B，操作系统的驱动队列长度不透出），按至少 1 行记账"
  },
  "droppedLinesBeforeClose": 0,
  "droppedLinesAfterClose": 1
}
```

即：估算 12 B 被 32 768 B 在途读取吃掉 → `quantity: 'unknown'`、`estimatedBytes: null`、`count: 1`、丢行总账 0 → 1，**帧照发**（以前这里一条都没有）。

### 0.2 一并补：另外两条 purge 路径也记账

| 路径 | 处置 | `cause` |
| --- | --- | --- |
| `close()`（原已记） | 记账 | `close-while-paused` |
| 烧录挂起 `suspendForFlash()` 交出端口 | **记账** | `suspend-while-paused` |
| 端口丢失：`#handleTransportLoss()`（intermittent）/ `#beginReconnect()`（autoReconnect）/ `#handleClose()`（端口自己断了） | **记账** | `lost-while-paused` |

三条路径共用同一个 `#accountPausedDiscard(cause)`，`message` 里按 cause 换成「关闭会话 / 烧录挂起 / 端口丢失」。同一段暂停用 gate 的段号去重（`currentEpisode().id` ↔ `#accountedEpisodeId`）：端口先自己断、用户随后再点断开，也只记一次账。**说明**：去重是防御性的（正常路径记账后必然 `detach()`/`reset()` 把段清掉，所以测试里没有能触发双重记账的场景），如实记在这里。

### 0.3 新增/调整用例（`test/source-backpressure.test.mjs` 12 → 15 条）

| 用例 | 断言要点 |
| --- | --- |
| 暂停期间有 32 KiB 在途字节时，关闭仍然必须记账（数量未知，不许报 0） | 有帧；`count ≥ 1`；`quantity === 'unknown'`；`estimatedBytes === null`；文案含「数量未知」；`droppedLines` 增加 |
| 烧录挂起也会把暂停中丢弃的尾巴记账（`cause=suspend-while-paused`） | 有帧；`count ≥ 1`；`quantity === 'unknown'`；总账增加 |
| 端口丢失/重连也记账（`cause=lost-while-paused`），同一段暂停不重复记账 | 有帧；`count ≥ 1`；总账增加；随后 `close()` 不再追加第二条 |
| 原有「暂停中关闭…必须记账」 | 加 `sleep(10)` 让暂停时长确定 > 0，断言 `quantity === 'estimated'` 且 `estimatedBytes > 0`（两档都有用例） |

### 0.4 变异（本轮 10 组，全部按预期打红）

| # | 变异 | 改法 | 结果 |
| --- | --- | --- | --- |
| R1 | **`silent-zero`（本轮必修）** | 把 `quantity = estimatedBytes > 0 ? … : 'unknown'` 换回 `if (estimatedBytes <= 0) return; const quantity = 'estimated';` | 🔴 红 3 条：32 KiB 在途、烧录挂起、端口丢失（三条「估算为 0」路径全部暴露） |
| R2 | `no-suspend-accounting` | 删掉 `suspendForFlash` 里的记账 | 🔴 红 1 条（烧录挂起） |
| R3 | `no-lost-accounting` | 删掉两处 `lost-while-paused` 记账 | 🔴 红 1 条（端口丢失） |
| R4 | `no-purge-accounting` | 删掉 `close()` 里的记账 | 🔴 红 3 条（关闭 purge、32 KiB、实测吞吐基准） |
| R5 | `no-transport-pause` | `SerialPortTransport.pauseReading()` 开头 `return false` | 🔴 红 2 条（`serial-transport-pause`） |
| R6 | `no-worker-flush` | 删掉 `applyReadControl` 里的 `batcher?.flush()` | 🔴 红 1 条（worker 顺序） |
| R7 | `baud-basis-always` | 估算基准退回标称码率 | 🔴 红 1 条（实测吞吐基准） |
| R8 | `totalBytes-as-read` | gate 的 `bytesRead` 退回 `#totalBytes` | 🔴 红 2 条（半行原始字节、32 KiB 在途） |
| R9 | `frame-reverse` | `splitDataFrame` 每帧行序反转 | 🔴 红 1 条（序列比对） |
| R10 | `no-disconnect-reset` | 删掉 `state:disconnected` 的本地状态归零 | 🔴 红 1 条（同一 ws 跨 close/open） |

还原后 `test/source-backpressure.test.mjs` + `serial-transport-pause` + `serial-worker-read-control` 共 **19 条全绿**。

### 0.5 全量结果

| 项 | 第二轮 | 本轮 |
| --- | --- | --- |
| `npm test` | 827 / 824 / 3 | **830 / 827 / 3**（失败项与基线同名） |
| 新增用例 | 17 | **20**（`source-backpressure` 12 → 15，另 4 条不变） |
| `build-client` | 无 diff | **无 diff**（`already up to date`） |
| bench | 13000/13000、digest `e3db8327` | 同（`identical: true`、`deliveredWhilePaused: 0`、pause/resume 各 1） |
| 水位 / 回滞 / 8 MiB 闸门 / 33 ms 合帧 / 暂停恢复主链路 | 未动 | **未动** |

---

## 0.6 结论（第一、二轮）

| 项 | 结果 |
| --- | --- |
| 必修 1 | ✅ 选**甲（记账）**：`close-while-paused` 进既有 `dropped` 口径，冻结卡的对账从 `unknown` 落到有数字的 `missing` |
| 必修 2 | ✅ 两条新用例（`test/serial-transport-pause.test.mjs`、`test/serial-worker-read-control.test.mjs`），评审的 M7/M8 覆盖率探针**现在都必红** |
| 必修 3 | ✅ 判据换成**原始字节层**（`onData` 调用次数/字节数 + 真 `SerialPortTransport`），13000 行改成**逐行序列比对 + 校验和**（`e3db8327`），快照行单独数 |
| 顺手闭环 | S3-4、S3-5、S3-7 全做；S4-9、S4-10、S4-12 做；S3-6、S3-8 未做（理由见 §6） |
| `npm test` | **827 tests / 824 pass / 3 fail**，失败项与基线同名（原提交是 818/815/3，本次 +9 条用例） |
| `build-client` | `already up to date`，`client.js` 无 diff |
| 变异 | 原 6 组**仍全红**；新增 7 组**全部按预期打红各自用例** |

---

## 1. 必修 1 · 暂停中关闭会静默 purge 驱动里的尾巴

### 1.1 甲还是乙：选甲，理由

评审给了两条路。我选**甲（记账）**，理由按重要性排：

1. **不记账等于让「可解释的丢弃」永久变成「不可解释的丢弃」。** 「断开即冻结」卡的重拉对账（`client-src/model/serial-log-model.js:1427-1443`）只看 `snapshot.droppedLines` 的增量：不记这笔账，`dropDelta` 永远是 0，界面只能落到 `unknown`（「断开期间可能有未显示的数据」）；记了账就落到 `missing`，并给出具体行数。
2. **量级被本卡放大了。** 以前断开时驱动里常态只有几百字节，现在最多是整个暂停容量（`PAUSED_READ_CAPACITY_BYTES = 68 KiB`）。同一个「静默丢弃」在放大 100 倍以后不能只靠一句文案。
3. **乙的代价其实更高**：要改面板文案（`client-src` 本卡禁改），而且用户看到的仍是「可能有」——既动了禁改区，又没换来数字。
4. **甲的代价只有一条帧字段**：不改 close 语义（仍然 purge、仍然立刻放手，不与 `U-serial-close-rx-abort` 卡打架），客户端零改动就能显示数字。

### 1.2 实现

- `SerialSession.close()` 在 `#readBackpressure.reset()`（放开读取）**之前**调 `#accountPausedClose()`：此刻「暂停了多久、期间读出多少字节」还在。
- 估算式：`吞吐 × 暂停时长 − 暂停期间已读原始字节`，再按 `PAUSED_READ_CAPACITY_BYTES` 封顶（驱动里最多存得下链路容量；超出部分在暂停期间已按溢出告警记过账，不重复算）。
- 帧（新增字段，不改既有字段含义）：

```json
{
  "type": "dropped",
  "count": 251,
  "total": 251,
  "cause": "close-while-paused",
  "estimated": true,
  "pausedMs": 1414,
  "estimatedBytes": 16289,
  "bytesPerSecond": 11520,
  "averageLineBytes": 64.99,
  "message": "暂停中关闭会话：驱动里约 16289 字节（约 251 行）未读出即随 close 丢弃（估算基准 11520 B/s、实测平均行长 65.0 B）"
}
```

- 顺序：**先记账、后 `state:disconnected`**（用例断言 `purgeIndex < stateIndex`），客户端先看到数字再看到状态。
- 账进同一本丢行总账：`#droppedLinesTotal() = 环形缓冲挤出 + 读取暂停溢出 + 暂停中关闭 purge`，`stats` / `snapshot` / `dropped` 三处一致，重载不回落。
- 顺手改掉评审点名的误导注释（`host/serial-transport.js` 的 close 注释现在写清「放开接收之后紧跟着 PurgeComm，尾巴会被丢掉，丢多少由会话侧记账」）。

### 1.3 估算基准：优先「暂停前实测吞吐」

评审的 S3-5 指出「按标称码率估」在 USB CDC 上会明显低估。这里补上：`#emitStats` 每秒用**原始字节**算一次实测吞吐，暂停那一刻把它快照成 `#bytesPerSecondAtPause`；估算优先用它，没有历史（刚连上还没跑满一个 stats 周期）才退回 `baudRate/10`。

实测两组（同一场景：115200、暂停约 1.41 s、替身按模型速度写）：

| 场景 | 估算基准 | 估算字节 | 行数 |
| --- | --- | --- | --- |
| 默认 stats 间隔（1 s，暂停前没跑满一个周期） | 11 520 B/s（标称码率） | 16 289 B | 251 |
| stats 间隔 20 ms（量到了实测吞吐） | **4 322 581 B/s**（实测） | 68 KiB（封顶） | **1 072** |

同一时刻模型里驱动真的被 purge 了 4 MiB——**这两个数都还是下界**，因为替身不守码率。这就是为什么帧里必须带 `estimated: true` 和分母，而不是冒充精确值。

### 1.4 诚实的边界（写进代码注释与本报告）

- 操作系统**不**透出「驱动队列里排着多少」，用户态拿不到精确值；`COMSTAT.cbInQue`（`ClearCommError`）在 Windows 上能拿「还排着多少」，但**拿不到「已经丢了多少」**。
- 因此这笔账的定位是「**可解释的量级**」：让对账落到一个数字，而不是 `unknown`。想要更准只能上原生调用，且仅 Windows、且只能减少误差。
- 估算假设设备按「暂停前实测吞吐」继续发；如果设备在暂停期间自己降速/停发，会高估。

---

## 2. 必修 2 · 两条生产链路补用例

### 2.1 生产 `SerialPortTransport.pauseReading / resumeReading`（`test/serial-transport-pause.test.mjs`）

**驱动方式**：真 `SerialPortTransport` + 真 Node `Readable`（`FakeSerialPort extends Readable`）+ 显式「驱动队列 + 泵」模型。设备写进 `driver` 队列，只有流没被暂停时 `pump()` 才 `push()` 进 Readable；`pause()/resume()` 计数；`flush()` 记 purge 字节。`nativePurge` 注入成桩并 `throw`，保证**绝不会**走到 koffi/Windows API（不碰真实设备）。

断言（第一条用例）：

- `pauseReading()` 第一次返回 true、重复返回 false，且 `port.pause()` **真的被调到**（`pauseCalls === 1`）；
- 暂停期间 `port.deviceWrite()` 两批 → `onData` **一次都没触发**（`chunks.length` 不变），字节停在 `driver`（`driverBytes > 0`）；
- `resumeReading()` 之后 `resumeCalls` 增加、`driverBytes === 0`，交回的字节**一个不差、顺序不变**（`while-paused-1\r\nwhile-paused-2\r\n`）；
- 再次按住是**新的**暂停（`pauseCalls === 2`），不是幂等吞掉。

第二条用例把「close 会 purge 驱动尾巴」钉在传输层：暂停 → 写进驱动 → `close()` → `flushCalls >= 1`、`purgedBytes > 0`、**这些字节没有进会话**（`chunks.length` 不变）。这条是必修 1 记账语义的前提（close 确实会丢尾巴），避免将来有人把 close 改成「先读干净」时账目莫名其妙。

**变异**：`SerialPortTransport.pauseReading()` 开头 `return false`（= 评审 M8）→ 两条用例**都红**。

### 2.2 worker 的「先 flush 再 pause」（`test/serial-worker-read-control.test.mjs`）

为了让这条顺序**可测**，把 worker 里的读取控制抽成导出函数 `applyReadControl(message, { port, dataBatcher })`，消息处理改为调用它；同时把 worker 的进程级钩子（`uncaughtException` / `unhandledRejection` / `disconnect` / `message`）收进 `if (isWorkerEntry)`（`typeof process.send === 'function'`）——这样测试 import 这个文件不会把钩子挂到测试进程上。被 fork 时行为与原来完全一致。

**驱动方式**：真 `DataBatcher`（真合批逻辑）+ 记账假 port。先 `push` 两段（`half-a`、`half-b\r\nnext-partial`，**含半行**），此时还在合批里没发出去；然后 `applyReadControl({type:'pauseRead'})`。

断言：

- 事件顺序必须是 `['send', 'pause']`——**先交字节、再停读**；
- 交出去的内容是 `half-ahalf-b\r\nnext-partial`（暂停瞬间已读到的全部原始字节，含半行）；
- `batcher.pendingBytes === 0`（flush 后不留字节）；
- `resumeRead` 只 `resume`；非读取控制消息（`open` / `null`）返回 false 且**无副作用**；
- 第二条用例：`port`/`dataBatcher` 缺一个也不炸（`pauseRead` 早于 `open` 的竞态）。

**变异**：删掉 `batcher?.flush()`（= 评审 M7）→ 用例红（事件顺序变成 `['pause']`）。

---

## 3. 必修 3 · 「不丢」的证据加严

### 3.1 判据换到原始字节层

- **会话侧**：新增 `#receivedBytes`，在 `#handleData` 里按 `chunk.length` 累加（含半行）。`ReadBackpressureGate` 的 `bytesRead` 与两个估算都改用它；`lastEpisode.bytesRead` 从此是**原始字节**口径。
- **传输层替身**：从「写入侧 `if (paused) return`」改成「**驱动队列 + 泵**」——`deviceWrite()` 永远先入队，`#pump()` 在暂停时不干活；并记 `deliveredCalls` / `deliveredBytes`。
- **断言**：暂停期间 `deliveredCalls` 增量 **0**、`deliveredBytes` 增量 **0**（原始字节层），同时 `sessionTotalBytes` 也不动。
- **新增半行用例**（直击评审的探针 D）：暂停期间让「暂停前已发出、暂停后才返回」的那次读交回 `half-line-without-newline`（20 B，无换行）——
  - `transport.deliveredBytes` 增加 20（传输层确实交出了半行）；
  - `session.getStats().totalBytes` **不变**（半行不进行字节）——这正是不能用它当判据的原因；
  - 恢复后 `lastEpisode.bytesRead === 20`（原始字节口径看得见半行）。
- **真传输层**再补一层机制性证据（§2.1 的第一条用例）：暂停期间 `onData` 零触发、字节停在驱动队列。

### 3.2 逐行序列比对（不再是只比总数）

`test/source-backpressure.test.mjs` 与 `scripts/bench-serial-read-backpressure.mjs` 都改成：

- `receivedSequence(ws)`：只取 `data` 帧、**按帧序、行序**展开成 `text` 数组（`snapshot` 是重发，单独数）；
- `snapshotLines(ws)` 单独统计，并断言订阅快照为 0 行——不再靠「中途恰好没有快照」成立；
- `firstMismatch(actual, expected)`：报第一处不一致的**下标 + 实际值 + 期望值**；
- `sequenceDigest(lines)`：FNV-1a 校验和，一句话断言「一字不差、顺序不变」。

实测（`node scripts/bench-serial-read-backpressure.mjs`，13000 行）：

```json
"sequence": {
  "written": 13000, "received": 13000, "snapshotLines": 0,
  "digestExpected": "e3db8327", "digestReceived": "e3db8327",
  "firstMismatch": null, "identical": true
},
"rawBytes": { "deliveredCalls": 19, "deliveredBytes": 1066000,
              "deliveredWhilePaused": 0, "deliveredCallsWhilePaused": 0 }
```

即：13000 行的**顺序与内容**逐行一致（不只是总数），且暂停期间传输层**一个字节都没交**。

**变异**：`splitDataFrame` 把每帧的行 `.reverse()`（总数不变、序列变了）→ 用例 1 红（`firstMismatch` 指出第一处）。

---

## 4. 变异表

### 4.1 原 6 组（返修后复核，必须仍全红）

| # | 变异 | 改法 | 结果 |
| --- | --- | --- | --- |
| M1 | `no-pause` | 会话 `#pauseTransportReading()` 直接 `return false` | 🔴 红 **10** 条（除「单帧上限」「水位纯函数」外的全部用例） |
| M2 | `no-isolation` | `setConsumerBackpressure` 按住「最近活跃会话」 | 🔴 红 1 条（隔离） |
| M3 | `no-cleanup` | 去掉 `cleanup()` 里的 `pushBackpressure(false)` | 🔴 红 1 条（断开/关闭/重连） |
| M4 | `no-overflow-warning` | `onOverflow` 换成空函数 | 🔴 红 1 条（溢出告警） |
| M5 | `no-frame-cap` | `splitDataFrame(lines, null, bytes, 0)` | 🔴 红 1 条（单帧上限） |
| M6 | `high-watermark-too-high` | 高水位 = 32 × 256 KiB = 8 MiB | 🔴 红 5 条（不丢/序列、purge 记账、实测吞吐基准、溢出告警、水位纯函数） |

### 4.2 新增 7 组（每条对应一条必修）

| # | 变异 | 改法 | 结果 |
| --- | --- | --- | --- |
| N1 | `no-transport-pause`（= 评审 M8） | `SerialPortTransport.pauseReading()` 开头 `return false` | 🔴 红 2 条（`serial-transport-pause` 全部） |
| N2 | `no-worker-flush`（= 评审 M7） | 删掉 `applyReadControl` 里的 `batcher?.flush()` | 🔴 红 1 条（worker 顺序用例） |
| N3 | `no-purge-accounting` | 删掉 `close()` 里的 `#accountPausedClose()` | 🔴 红 2 条（purge 记账、估算基准） |
| N4 | `baud-basis-always` | `#estimateBytesPerSecond()` 永远返回标称码率 | 🔴 红 1 条（估算基准用实测吞吐） |
| N5 | `totalBytes-as-read` | gate 的 `bytesRead` 退回 `#totalBytes` | 🔴 红 1 条（半行原始字节） |
| N6 | `frame-reverse` | `splitDataFrame` 每帧行序反转 | 🔴 红 1 条（序列比对） |
| N7 | `no-disconnect-reset` | 删掉 `stream.js` 里 `state:disconnected` 的本地状态归零 | 🔴 红 1 条（同一 ws 跨 close/open） |

每组改完都原样还原，还原后 `test/source-backpressure.test.mjs` 12 条全绿。

---

## 5. 全量结果

| 项 | 原提交 | 本次 | 基线（025b8b5） |
| --- | --- | --- | --- |
| `npm test` 用例数 | 818 | **827** | 810 |
| 通过 / 失败 | 815 / 3 | **824 / 3** | 807 / 3 |
| 失败项 | ① architecture L0 ② locale metadata ③ docs/DETAIL.md | **完全同名 3 条** | 同 |
| `build-client` | 无 diff | **无 diff**（`already up to date`） | — |
| 33 ms 合帧 / 8 MiB 闸门 / 水位 | 原值 | **原值未动** | — |

新增用例 9 条：`test/source-backpressure.test.mjs` 7 → **12**（+5：半行原始字节、purge 记账、实测吞吐基准、烧录 reapply、同一 ws 跨 close/open），`test/serial-transport-pause.test.mjs` **2**，`test/serial-worker-read-control.test.mjs` **2**。

---

## 6. 逐条回应评审清单

| 编号 | 处置 |
| --- | --- |
| **S2-1** 生产 `pauseReading` 零用例 | ✅ 做（§2.1，N1 变异必红） |
| **S2-2** 暂停中 close 静默 purge | ✅ 做（§1，选甲；并改掉误导注释） |
| **S2-3** worker `flush → pause` 零用例 | ✅ 做（§2.2，N2 变异必红） |
| **S3-4** 用例 2 判据换传输层观测 | ✅ 做（§3.1：原始字节层 + 真传输层） |
| **S3-5** 文案与分母 | ✅ 做：文案改成「超出安全窗口的这段时间内约 N 行」，帧里带 `bytesPerSecond` / `averageLineBytes` / `estimatedBytes`，分母不再只写在自测记录里 |
| **S3-6** 安全窗口到点先 resume 再告警 | ⏸ **未做**。理由：这条会把「丢在驱动里（不可恢复）」换成「丢在 8 MiB 闸门（可从环形缓冲补回）」，属于**行为变更**，不在本次 3 条必修范围内；而且它会改变用例 7 的语义（告警时已经放开）。我认同评审的分析方向，建议单独一张卡定夺（改动只在 `#armOverflowTimer` 一处） |
| **S3-7** 比序列/校验和、排除快照 | ✅ 做（§3.2） |
| **S3-8** 老 worker 无 ack / 能力位 | ⏸ **未做**（同上，属协议增强；当前生产入口 `index.js` 走进程内 `SerialPortTransport`，子进程传输只走默认工厂与测试） |
| **S4-9** `reset()` 后 stream 侧 `readPaused` 仍 true | ✅ 做：`state:disconnected` 时把本地暂停状态归零并停轮询，`state:connected` 时恢复；顺带引入 `sessionClosed` 防止「刚断开又被同一帧重新按住」。用例 + N7 变异 |
| **S4-10** `lineBytes?.[index] ?? 0` 静默兜底 | ✅ 做：缺参改为**按行文本现算**（不再绕过字节上限）。这是纯防御性改动（正常调用点行为不变），因此没有专门用例，如实记在这里 |
| **S4-11** 「1 MiB = 4 个满帧」是行文本口径 | 📝 已在自测记录 §2 补注：线上字节约为行文本的 1.2–1.4 倍，真实余量约 20 帧出头，结论（1 MiB 不改）不变 |
| **S4-12** 烧录 / 重连 `reapply()` 零用例 | ✅ 做（烧录挂起→恢复后重新按住，用例 11；重连与烧录共用 `#setState('connected') → reapply()` 这一处） |
| **S4-13** 「切标签」口径不准 | 📝 自测记录与本文已改为「关面板 / 连接断（客户端切标签不断 ws）」，不再把切标签算作收尾路径 |

---

## 7. 仍未覆盖（诚实清单，接续自测记录 §6）

1. **真机上 `SerialPort.pause()` 的实际吸收量没量过**（本卡禁止碰真实设备）：`PAUSED_READ_CAPACITY_BYTES = 68 KiB` 仍是推断值（驱动 4 KiB + `SerialPort` highWaterMark 64 KiB）。真机驱动更小则丢得更早——所以告警与 purge 记账都带 `estimated`。
2. **purge/overflow 的行数是估算**，且是**下界**（§1.4）。想更准只能上 `ClearCommError`/`COMSTAT.cbInQue`（Windows、仍拿不到「已丢多少」）。
3. **`splitDataFrame` 的缺参兜底（S4-10）没有专门用例**：正常调用点都传了字节数组，行为不变；要测需要把内部函数导出，代价大于收益。
4. **S3-6 / S3-8 未做**（理由见 §6）。
5. **同一会话多 viewer 共享一个物理口**：一个停摆另一个也停收，物理上无法只暂停一部分读（自测记录 §6.3 已写）。

---

## 8. 复现命令

```bash
# 三个受影响用例文件（12 + 2 + 2 条）
node --test --test-isolation=none test/source-backpressure.test.mjs
node --test --test-isolation=none test/serial-transport-pause.test.mjs
node --test --test-isolation=none test/serial-worker-read-control.test.mjs

# 实测（13000 行序列比对 + 原始字节层）
node scripts/bench-serial-read-backpressure.mjs

# 全量
npm test
node scripts/build-client.mjs
```
