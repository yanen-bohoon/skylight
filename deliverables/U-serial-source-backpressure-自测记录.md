# U-serial-source-backpressure 自测记录

> 责任卡：源头回压 + 加大缓冲：让串口爆发时不再在传输中途丢帧
> 分支 / 基线：`yanen-bohoon/source-backpressure` @ `025b8b5`
> 改动范围：`host/stream.js`、`host/serial-session.js`、`host/serial-service.js`、`host/serial-transport.js`、`host/serial-worker.js`、新增 `host/read-backpressure.js`；测试 `test/source-backpressure.test.mjs`（新增 7 条）、`test/child-transport.test.mjs`（新增 1 条）；实测脚本 `scripts/bench-serial-read-backpressure.mjs`（新增）。
> 未动：`client-src/**`、`client.js`、RPC 路由与载荷、WebSocket 帧格式与既有字段、33 ms 合帧、8 MiB 兜底闸门、`host/log-ring-buffer.js` 的容量。

> ⚠ **本文是首次提交时的记录，已按评审 3 条必修返修。** 返修后的口径、用例清单与全量数字以
> `U-serial-source-backpressure-补强报告.md` 为准。本文中被取代的部分：
> - §5.1 的「13000 写 / 13000 收」→ 返修后改成**逐行序列比对 + 校验和**（13000 行 digest `e3db8327` 双向一致）；
> - §5.2 的「暂停期间 0 字节」→ 判据从 `getStats().totalBytes` 换成**原始字节层**（`onData` 调用次数/字节数，含半行）；
> - §5.5 的告警文案 → 改成「超出安全窗口的这段时间内约 N 行」，帧里新增 `estimatedBytes` / `bytesPerSecond` / `averageLineBytes` 三个可复核字段；
> - §5.7 的用例清单（8 条）→ 现为 **17 条**（`source-backpressure` 12、`serial-transport-pause` 2、`serial-worker-read-control` 2、`child-transport` 1）；
> - §5.8 的 `npm test` 数字（815 / 3）→ 现为 **824 / 3**（827 tests，失败项同名）；
> - §6 新增「暂停中关闭会 purge 驱动尾巴」已改为**记账**（`dropped` 帧 `cause: close-while-paused`），不再属于未覆盖项。

---

## 0. 结论先说（含一条必须先讲清的前提偏差）

**做完的事**：WebSocket 发送缓冲到 **1 MiB** 时，Host 会**按住这条会话的串口读取**（`SerialPort.pause()`，仓库里此前一处都没用），回到 **256 KiB** 时恢复；字节停在驱动缓冲里。停摆期间 `streamDroppedLines` 增量 **0**，恢复后**行数完全连续**（13000 写 / 13000 收）。按会话隔离（两条会话各有自己的按名），断开 / 切标签 / 关闭 / dispose 都会把按名撤干净。暂停超过「链路能吸收的时长」时按既有 `dropped` 帧口径**明确告警**，不静默。8 MiB 兜底闸门**原样保留**，实测一次都没触发。

**必须先说的偏差（关系到「加大缓冲」这一半）**：卡片背景写「内存环形缓冲目前 2000 行 / 256KB」，**仓库实况不是这样**：

| 卡片说法 | 仓库实况 | 证据 |
| --- | --- | --- |
| Host 环形缓冲 2000 行 / 256 KB | **100 000 行 / 32 MiB**（面板开会话时还显式传 `maxLines: 100000`、`maxBytes: 33554432`） | `host/log-ring-buffer.js:1-2`；`host/serial-session.js` 构造默认 `maxLines = 100000, maxBytes = 32 * 1024 * 1024`；`client-src/lib/settings-constants.js:21-22`；`client-src/model/serial-log-model.js:2036-2037` |
| 「2000 行」 | 是**面板侧**的日志窗口 `MAX_LOG_LINES = 2000`（`client-src/lib/model-constants.js:55`，经 `client-src/lib/model-helpers.js:75-76` 裁剪）；以及 Host 的**快照预算** `DEFAULT_PANEL_SNAPSHOT_MAX_LINES = 2000` | 同上 |
| 「256 KB」 | 是 Host 的**单帧上限** `MAX_PENDING_DATA_BYTES = 256 * 1024` | `host/serial-session.js:26` |

也就是说：**Host 的环形缓冲本来就比卡片要求的 2–5 万行大一个量级（10 万行 / 32 MiB），把它「提到 2–5 万」是缩小而不是加大**；真正让用户只看到 2000 行的是 `client-src` 里的窗口，而本卡边界明令「不动 `client-src/**`」。两条硬性要求彼此冲突，我按更硬的一条执行：**不动 `client-src`，也不去缩小 Host 缓冲**，把结论和内存实测量在这里交清（§5.6），并把这一半里**真正会影响成本、且落在 `host/**` 的那条**修掉——`MAX_PENDING_DATA_*` 从来没有真正保证「一帧最多 2000 行」（单个 chunk 一次读进几千行时会整段发成一帧），现在补成硬上限并加了守门用例（§5.6(b)）。

「原始字节落盘」这半条**没做**，理由与建议见 §6 未覆盖项——它需要一个读盘接口 / 历史面板配合，属另一张卡；硬塞进来等于加一个没人读的磁盘写子系统。

---

## 1. 边界执行清单

| 约束 | 执行情况 |
| --- | --- |
| 不改 WebSocket 帧格式与既有字段 | 一条帧格式都没改；只在**溢出告警帧**上新增 `cause` / `estimated` / `pausedMs` / `safePauseMs` / `message` 五个**新增**字段（`dropped` 帧本来就存在） |
| 不动 `client-src/**` | `git status` 里没有 `client-src` 任何文件；`node scripts/build-client.mjs` 输出 `already up to date`，`client.js` 无 diff |
| 不动 33 ms 合帧 | `DEFAULT_DATA_FLUSH_INTERVAL_MS = 33` 原值 |
| 不删 8 MiB 兜底闸门 | `MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024` 原值，只补了注释说明它是「最后一道闸」；实测整轮一次都没触发 |
| 不对真实设备读写、不关 / 重启桌面端 | 全部用假传输层（模拟驱动缓冲），没有打开任何 COM 口，没有启动或结束桌面端 |
| 不改 RPC / 会话对外契约 | `SerialSession` 只新增 3 个方法（`holdReading` / `releaseReading` / `getReadBackpressure`），`SerialLogService` 只新增 1 个（`setConsumerBackpressure`）；`subscribe()` 的签名与返回值未变 |

---

## 2. 水位阈值与依据

| 常量 | 值 | 依据 |
| --- | --- | --- |
| `READ_BACKPRESSURE_HIGH_WATERMARK_BYTES` | **1 MiB** | 一帧 `data` 最多 256 KiB（`MAX_PENDING_DATA_BYTES`），1 MiB = **4 个满帧**，刚好吸收「一次长重绘 + 一帧在途」；同时离 8 MiB 兜底闸门还有 **7 MiB（28 个满帧）** 的恢复余量——暂停发出时在途的几帧怎么排队都撞不到闸门，这正是「停摆期间 `streamDroppedLines` 增量为 0」的结构保证 |
| `READ_BACKPRESSURE_LOW_WATERMARK_BYTES` | **256 KiB** | = 1 个满帧；与高水位成 **4:1 回滞**。低水位若贴着高水位，消费者读掉几帧就立刻再触顶，pause/resume 会按帧率抖动 |
| `READ_BACKPRESSURE_POLL_MS` | **100 ms** | `ws.bufferedAmount` 只在 socket 排空时下降，不发帧就没人来查；暂停期间必须自己定时看。100 ms 对「恢复延迟」可忽略，对 Host 定时器负担也小 |
| 高水位「明显低于 8 MiB」 | 1 MiB / 8 MiB = 1/8 | 留 8 倍余量 |

水位决策被单独拎成纯函数 `readBackpressureTransition()`（`host/read-backpressure.js`），用例 7 直接测它，并断言 `HIGH < 8 MiB`、`LOW < HIGH`、`HIGH / LOW ≥ 3`。

---

## 3. 安全窗口与溢出判据（为什么「暂停太久」要按码率算）

暂停读取后，字节只能停在两极：**驱动 RX 缓冲**（Windows 串口默认 4 KiB，`serialport` 不调 `SetupComm`）+ **SerialPort 这条 Duplex 的 highWaterMark**（默认 64 KiB）。再往后的字节只能靠设备侧挡住（USB 端点 NAK / UART FIFO 硬件流控），挡不住就是真的丢。

于是：

```
PAUSED_READ_CAPACITY_BYTES = 68 KiB = 69632 B
safeReadPauseMs(baud) = 69632 / (baud / 10) * 1000      // 8N1，每字节 10 bit
```

| 码率 | 字节率 | 安全暂停窗口 |
| --- | --- | --- |
| 115 200 | 11 520 B/s | **≈ 6 044 ms** |
| 921 600 | 92 160 B/s | **≈ 756 ms** |
| 2 Mbaud | 200 000 B/s | **≈ 348 ms** |
| 5 Mbaud | 500 000 B/s | **≈ 139 ms** |

到窗口就发告警（每 30 s 补报增量），并**继续**暂停（卡片要求的是「如实告警」，没有要求自动放开）。这也解释了为什么告警判据不能拍一个固定秒数：同一个 `pause()` 在 115200 上能安全按住 6 秒，在 5 Mbaud 上 139 ms 就开始丢。

---

## 4. 实现要点

```
ws.bufferedAmount ≥ 1 MiB
  → host/stream.js 每条连接自己的 checkWatermark()
  → service.setConsumerBackpressure(sessionId, 'ws-N', true)
  → SerialSession.holdReading('ws-N')                     // 按名记账，0→1 才真的按
  → ReadBackpressureGate → transport.pauseReading()
      · SerialPortTransport: port.pause()                  // 生产入口（index.js）
      · ChildProcessSerialTransport: IPC {type:'pauseRead'} → worker: dataBatcher.flush() + port.pause()
回到 ≤ 256 KiB
  → … releaseReading('ws-N') → 1→0 才恢复 → transport.resumeReading()
```

- **暂停期间继续按 100 ms 轮询**，因为不发帧就没人来查水位。
- **每一帧之后（含被 8 MiB 闸门丢掉的那条路径）都查一次水位**，所以即使先撞到闸门，下一帧也会把源头按住。
- **重连 / 烧录后重新按住**：`#setState('connected')` 里调 `reapply()`——消费者还停摆，新端口连上就先停住，不先灌一批再停。
- **收尾**：`close()` 里 `reset()`（清按名 + 恢复），`#detachTransport()` 里 `detach()`（清暂停状态、保留按名），WebSocket `cleanup` 里无条件 `pushBackpressure(false)` + 停轮询。
- **丢行总账统一**：`#droppedLinesTotal() = 环形缓冲挤出 + 读取暂停超时估算`，`stats` / `snapshot` / `dropped` 三处都用它，重载后数字不会回落（沿用背压卡「保留」的口径）。

---

## 5. 验收逐条实测

### 5.1 验收 1：不丢数据（用例 1 + bench）

`node scripts/bench-serial-read-backpressure.mjs`（真 `SerialSession` + 真 `SerialLogService` + 真 `host/stream.js`；假传输层模拟带容量的驱动缓冲；消费者用 `bufferedAmount` 模拟）：

| 项 | run 1 | run 2 | run 3 |
| --- | --- | --- | --- |
| 触顶暂停时刻 | 539 ms | 524 ms | 527 ms |
| 暂停时 `bufferedAmount` | 1030.4 KiB | 1030.4 KiB | 1030.4 KiB |
| 暂停持续 | 316 ms | 314 ms | 312 ms |
| 期间读到字节 | **0** | **0** | **0** |
| 恢复时刻 | 860 ms | 843 ms | 843 ms |
| 恢复时 `bufferedAmount` | 0 KiB | 0 KiB | 0 KiB |
| 设备写入行数 / 客户端收到行数 | **13000 / 13000** | 13000 / 13000 | 13000 / 13000 |
| `streamDroppedLines` / `streamDroppedFrames` | **0 / 0** | 0 / 0 | 0 / 0 |
| 暂停 / 恢复次数 | 1 / 1 | 1 / 1 | 1 / 1 |
| 驱动缓冲溢出字节 | 0 | 0 | 0 |

用例 1 的断言口径与上面一致，并额外断言「暂停后没有新帧出去（也就没有可丢的帧）」——停摆期间一帧都没被丢，不是「丢了但记了账」。

### 5.2 验收 2：暂停真的发生（实测序列，bench run 1）

| 时刻 | `bufferedAmount` | 读取暂停 | 驱动缓冲里停着 | 会话累计读到 | 已发帧数 |
| --- | --- | --- | --- | --- | --- |
| 3 ms | 57.4 KiB | 否 | 0 KiB | 39.1 KiB | 2 |
| 314 ms | 629.7 KiB | 否 | 0 KiB | 429.7 KiB | 12 |
| **532 ms** | **1030.4 KiB** | **是** | 0 KiB | **703.1 KiB** | **19** |
| 563 ms | 1030.4 KiB | 是 | 40.0 KiB | 703.1 KiB | 19 |
| 624 ms | 1030.4 KiB | 是 | 120.1 KiB | 703.1 KiB | 19 |
| 718 ms | 1030.4 KiB | 是 | 240.2 KiB | 703.1 KiB | 19 |
| 811 ms | 6.4 KiB | 是 | **320.3 KiB** | 703.1 KiB | 19 |
| **848 ms** | **0 KiB** | **否** | 0 KiB | **1015.6 KiB** | **21** |

读法：暂停之后「会话累计读到」和「已发帧数」**一格都不动**，而驱动缓冲里的字节**线性增长**（每 20 ms 涨 40 KiB = 2 MB/s）——数据在驱动缓冲里等着，既没被收下也没被丢；恢复那一刻约 312 KiB 一次性读进来（703.1 → 1015.6 KiB）。

### 5.3 验收 3：按会话隔离（用例 3）

两条会话 `COM7` / `COM8`，两条 WebSocket。把 `COM7` 的连接顶到高水位：

- `COM7` 的传输层 `paused = true`；
- `COM8` 的传输层 `paused = false`，`pauseCount = 0`，继续收数据（3 批 × 200 行的增量完全到账）；
- 会话侧的按名：`COM7` 有 1 个（`ws-1`），`COM8` 有 0 个。

变异 `no-isolation`（把 `setConsumerBackpressure` 改成按住「最近打开的活跃会话」）→ 用例 3 红，其余 6 条绿。

### 5.4 验收 4：收尾干净（用例 4）

三段连续验证：

1. **断线（切标签 / 关面板）**：顶到高水位暂停后 `ws.close()` → `transport.paused = false`、`session.getReadBackpressure().paused = false`、`holdCount = 0`，并且驱动缓冲里停着的字节被读出来（`pendingBytes = 0`，不是丢）；
2. **重连**：新开一条 WebSocket，再灌 300 行照常收到；
3. **关闭会话**：再顶到高水位暂停后 `session.close()` → `paused = false`、`holdCount = 0`；随后 `session.open()` 重开 + 新连接，再灌 250 行照常收到（证明没有「永远暂停」的会话）。

「宿主 dispose」走的是同一条收尾链：`index.js` 的 `service.dispose()` → `session.dispose()` 不存在时 `session.close()`（`host/serial-service.js:1151-1170`），因此由第 3 段覆盖。变异 `no-cleanup`（去掉 `pushBackpressure(false)`）→ 用例 4 红。

### 5.5 验收 5：溢出告警（用例 5 + 定点实测）

场景：5 Mbaud（安全窗口 139 ms）+ 驱动缓冲 1 KiB，停摆不结束、设备继续发。实测告警帧（真代码跑出来的原样输出）：

```json
{
  "type": "dropped",
  "count": 47,
  "total": 47,
  "cause": "read-paused-overflow",
  "estimated": true,
  "pausedMs": 145,
  "safePauseMs": 139,
  "message": "读取已暂停 145ms，超过驱动缓冲可吸收的 139ms，至少约 47 行可能已在设备/驱动侧丢弃（按码率与实测平均行长估算）"
}
```

- 走的是**既有 `dropped` 帧口径**，客户端的「已丢弃 N 行」提示会亮，且这些行重载也补不回（`total` 进同一个累计账）。
- `estimated: true` 是必须的：操作系统**不**透出「溢出丢了多少字节」，只能按「超出安全窗口的时长 × 码率 ÷ 本会话实测平均行长」推算。同一轮里模型侧实际溢出 12 576 B，而首次告警只估了 47 行（≈3.1 KB）——因为首次告警只算「窗口之外」那 6 ms，之后每 30 s 补报增量。**这是下界，不是精确值**，所以文案写「至少约」。
- 用例 5 断言：`type === 'dropped'`、`estimated === true`、`count > 0`、`total >= count`、`message` 是字符串、`overflows >= 1`、`getStats().droppedLines` 含这笔账。
- 变异 `no-overflow-warning`（把 `onOverflow` 换成空函数）→ 用例 5 红。

### 5.6 验收 6：缓冲上限、内存估算、渲染成本

**(a) 环形缓冲的实况与内存估算**（实测堆：`node --expose-gc` 量 `LogRingBuffer` 前后 `heapUsed`，缓冲本身一行没改）

| 上限 | 平均行长 | 实际保留行数 | 文本字节 | 实测堆增量 | 折合每行 |
| --- | --- | --- | --- | --- | --- |
| 20 000 行 / 32 MiB | 80 字 | 20 000 | 1.60 MB | **3.64 MiB** | 191 B |
| 50 000 行 / 32 MiB | 80 字 | 50 000 | 4.00 MB | **9.16 MiB** | 192 B |
| 100 000 行 / 32 MiB（**现状默认**） | 80 字 | 100 000 | 8.00 MB | **16.44 MiB** | 172 B |
| 100 000 行 / 32 MiB（洪水，1000 字/行） | 1000 字 | **33 554**（字节上限先生效） | 33.55 MB | **35.59 MiB** | 1112 B |

结论：现状 10 万行 / 32 MiB 的堆占用是 **16–36 MiB**（长行时 32 MiB 字节上限先生效）；卡片想要的 2 万行只有 **3.6 MiB**。所以「加大」在 Host 侧已经没有余量可加——再加只是让 Host 多吃 10–20 MiB，用户能看到的行数由 `client-src` 的 2000 行窗口决定，对「传输中途丢帧」零收益。这一条按「不改容量 + 写清依据」处理：没有擅自缩小（会让现状回退），也没有擅自放大（白吃内存）。

**(b) `MAX_PENDING_DATA_*` 的重新审视（这条落在 `host/**`，已处理）**

- 结论：**不提高**。`MAX_PENDING_DATA_LINES = 2000` / `MAX_PENDING_DATA_BYTES = 256 KiB` 保持原值，理由有实测：单帧 2000 行时模型侧 `#handleFrame` 已经要 **14.96 ms**，一万行一帧要 **49.32 ms**（> 33 ms 合帧间隔，越积越多）。
- 同时发现并修掉一个真实缺口：这两个常量只保证「攒到上限就立刻发」，**并不保证「一次 chunk 读进几千行不会被整段发成一帧」**。现在 `splitDataFrame()` 兜住了硬上限：环形缓冲再大、一次读进几万行，任何一帧都不超过 2000 行 / 256 KiB（用例 6 守门，变异 `no-frame-cap` 红）。

**(c) 渲染单帧成本复核**（`node scripts/bench-log-render.mjs`，现有 bench）

| 场景 | 喂进模型的行数 | 实际绘制行数 | `renderMs` 平均 / p95 / 最坏 | 模型侧单帧 |
| --- | --- | --- | --- | --- |
| 固定 2000 行（窗口态） | 2000 | 201 | **1.187 / 2.279 / 3.048 ms** | 14.956 ms |
| 固定 **20000 行**（窗口态） | 20000 | 201 | **1.357 / 3.555 / 4.369 ms** | 49.323 ms |
| 展开态（`render-all`） | 2000 | 2001 | 6.408 / 8.548 / 10.251 ms | — |
| 展开态（`render-all`） | 20000 | 2001 | 6.535 / 9.551 / 13.018 ms | — |
| 洪水 5 s（900 行/s，1000 字/行） | 4539 | 201 | 1.469 / — / 4.718 ms（最坏帧 11.842 ms） | — |

结论：**把 2 万行喂进面板，单帧渲染成本 1.357 ms，远低于 8 ms**，和 2000 行（1.187 ms）同一量级——因为渲染卡把窗口钉在 200 行（`renderedRows = 201`），而面板模型自己还把行数裁到 `MAX_LOG_LINES = 2000`（喂 2 万行 `retained.linesInModel` 照样是 2000）。**加大缓冲不会把渲染拖回 70 ms**：成本与「绘制行数」成正比，与缓冲里存了多少无关。真正随帧线性变差的是**模型侧单帧处理**（2000 行 14.96 ms → 一万行 49.32 ms），这正是 (b) 保持 2000 行硬上限的依据。

### 5.7 验收 7：新增用例与变异表

新增 **8** 条（要求 ≥5）：

| # | 用例 | 文件 |
| --- | --- | --- |
| 1 | 消费者停摆时暂停串口读取，停摆期间一行都没丢，恢复后行数连续 | `test/source-backpressure.test.mjs` |
| 2 | 暂停 / 恢复的实测序列——停摆期间读取字节为 0，字节停在驱动缓冲里 | 同上 |
| 3 | 按会话隔离——一个会话停摆不会暂停另一个会话的读取 | 同上 |
| 4 | 断开 / 关闭会话都会放开读取，重连后还能正常读（不留永远暂停） | 同上 |
| 5 | 暂停太久、驱动缓冲溢出时必须告警（走既有 `dropped` 帧口径，不静默） | 同上 |
| 6 | 一帧最多 2000 行 / 256 KiB，单个 chunk 一次一万行也一样 | 同上 |
| 7 | 水位决策是纯函数，且安全窗口按码率算 | 同上 |
| 8 | `ChildProcessSerialTransport` 的 `pauseRead`/`resumeRead` 按顺序投给 worker，进程死掉后暂停状态作废 | `test/child-transport.test.mjs` |

定点变异（每次只改一处，跑 `test/source-backpressure.test.mjs`，再原样还原）：

| 变异 | 改法 | 结果 |
| --- | --- | --- |
| `no-pause` | `#pauseTransportReading()` 直接 `return false` | 🔴 **红 1、2、3、4、5**（源头从没被按住） |
| `no-isolation` | `setConsumerBackpressure` 改成按住「最近打开的活跃会话」 | 🔴 **红 3**（`COM8` 被牵连，`pauseCount ≠ 0`） |
| `no-cleanup` | 去掉 `cleanup()` 里的 `pushBackpressure(false)` | 🔴 **红 4**（断开后 `paused` 仍是 true，按名没撤） |
| `no-overflow-warning` | `onOverflow` 换成空函数 | 🔴 **红 5**（溢出静默） |
| `no-frame-cap` | `splitDataFrame(lines, null, bytes, 0)` | 🔴 **红 6**（一万行整段成一帧） |
| `high-watermark-too-high` | 高水位改成 `32 * FRAME_BYTES`（= 8 MiB） | 🔴 **红 1、5、7**（水位贴着兜底闸门 + 断言 `HIGH < 8 MiB`） |

每条用例至少被杀它自己的变异打红一次，且**没有互相顶替**：`no-isolation` 只红 3、`no-cleanup` 只红 4、`no-overflow-warning` 只红 5、`no-frame-cap` 只红 6。

### 5.8 验收 8：基线与构建

| 项 | 基线（`025b8b5` 原样） | 改后 |
| --- | --- | --- |
| `npm test` 通过数 | 807 | **815**（807 + 新增 8） |
| `npm test` 失败数 | 3 | **3** |
| 失败项 | ① `architecture: the documented L0 list matches the real core` ② `locale metadata is complete in English and Chinese and points at the detail document` ③ `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` | **完全相同的 3 条** |

三条失败是基线自带（这个工作树里 `docs/ARCHITECTURE.md`、`docs/DETAIL.md` 不存在，`docs/` 只有两张 png），与本卡无关；数量与名称前后一致。

`node scripts/build-client.mjs` → `client.js generated regions already up to date`，退出码 0，`git status client.js` 无 diff。新增 / 修改文件的 EOL 全是 LF、无 BOM（`*.js` / `*.mjs` 的 `eol=lf` 锁未破）。

---

## 6. 未覆盖项与已知局限

1. **没有在真机上验证 `SerialPort.pause()` 的实际吸收量。** 本卡禁止碰真实设备，所以「68 KiB」是**推断值**（Windows 串口默认 4 KiB + `SerialPort` 默认 highWaterMark 64 KiB），不是实测的驱动缓冲容量。真机若驱动缓冲更小（例如 `SetupComm` 被设成 1 KiB），丢数据会比告警更早发生——所以告警文案写「至少约」。
2. **安全窗口到点后不自动恢复读取**（只告警并继续保持暂停）。取舍：自动放开会让帧重新涌进 8 MiB 闸门、变成「记账丢帧」；保持暂停则数据真的停在源头。两条路都丢数据，卡片要求的是「如实告警」，所以选后者。若评审希望改成「到点自动放开 + 告警」，改动只在 `#armOverflowTimer` 一处。
3. **同一会话的多个 viewer 共享一个物理口**：一个 viewer 停摆就整条会话暂停，另一个 viewer 会短暂收不到新数据（它仍能拿到已缓冲的帧）。物理上无法只暂停一部分读，这是「按会话隔离」的必然边界；本卡的隔离要求是「会话之间互不牵连」，已满足。
4. **`serial-cli-bridge` 等非 WebSocket 消费者没有回压**：它们不经过 `host/stream.js`，不会按水位暂停（也从不主动暂停）。属本卡范围外。
5. **`ssh-terminal-stream.js` 没动**：本卡是串口链路，SSH 终端的流没有对应的「驱动缓冲暂停」语义。
6. **「原始字节落盘」没做。** 需要的是一套「会话结束后把原始字节写到哪儿、谁读、磁盘上限多少、洪水时会不会把盘写满」的约定（洪水量级 0.65–8 MB/s，一小时就是 GB 级），还要一个 RPC / 历史面板去读它——这些都属于另一张卡。硬塞进来会变成「没人读的磁盘写子系统」，违背「不加无关功能」。建议单独开卡，复用 `JsonFileDocumentStore`（`host/ssh-storage.js`），而不是往 `terminal-archives.json` 里塞 base64。
7. **告警行数是估算**（见 §5.5），不是精确丢失量：操作系统不给溢出计数，任何实现都只能估算。若将来要在 Windows 上取准，`ClearCommError` 的 `COMSTAT.cbInQue` 能拿到「驱动里还排着多少」，但拿不到「已经丢了多少」。
8. **`ChildProcessSerialTransport` 的暂停是「请求已提交」而不是「已生效」**：它把 `pauseRead` 投进 IPC 就返回，worker 在同一批消息里执行。生产入口 `index.js` 用的是进程内 `SerialPortTransport`（同步 `pause()`），所以这条路径只影响默认工厂/测试。

---

## 7. 复现命令

```bash
# 新增用例（8 条）
node --test --test-isolation=none test/source-backpressure.test.mjs
node --test --test-isolation=none test/child-transport.test.mjs

# 暂停 / 恢复实测序列（真链路 + 假传输层）
node scripts/bench-serial-read-backpressure.mjs                # 115200, 驱动缓冲 4 MiB
node scripts/bench-serial-read-backpressure.mjs 5000000 1024   # 5 Mbaud + 1 KiB：会因为溢出而 FAIL，这是预期的

# 渲染单帧成本（现有 bench）
node scripts/bench-log-render.mjs 0 0 80 2000                  # 窗口态 2000 行
node scripts/bench-log-render.mjs 0 0 80 20000                 # 窗口态 2 万行
node scripts/bench-log-render.mjs 0 0 80 20000 render-all      # 展开态 2 万行
node scripts/bench-log-render.mjs 5 900 1000                   # 洪水 5 s

# 全量基线与构建
npm test
node scripts/build-client.mjs
```
