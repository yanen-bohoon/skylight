# 源头回压（WS 高水位 → 暂停串口读取）· 评审报告

- 评审人：苟德拜（代码评审，只审不改）
- 评审对象：工作树 `source-backpressure`，基线 = main `025b8b5`（`025b8b517d430cc4d41be9578abf42ba3f155da3`），改动未提交
- 改动范围：`host/stream.js`、`host/serial-session.js`、`host/serial-service.js`、`host/serial-transport.js`、`host/serial-worker.js` + 新增 `host/read-backpressure.js`、`scripts/bench-serial-read-backpressure.mjs`、`test/source-backpressure.test.mjs`（7 条）、`test/child-transport.test.mjs`（+1 条）
- 评审边界：**只审 `host/**` 与测试**；`client-src` 另一张卡在改，未碰、也未把它算进本卡（本报告引用 `client-src` 只为判定语义交集）

## 0. 结论

**通过，0 条阻断。** 3 条应在合入前补的应修项（口径/用例级，不改语义正确性）、5 条建议、5 条备注。

一句话：**「到水位按住读、回低水位放开、按会话隔离、收尾清干净」这套实现是对的——我独立复现了自述的实测数字（13000/13000、`bytesRead=0`、暂停 306–318 ms、`pauseCount=1`），6 组变异也逐条重现；但「不丢」的判定目前只有替身自证，生产的 `SerialPortTransport.pauseReading()` 与 worker 的 `flush→pause` 一路零用例（删掉都不会红），而且「暂停中用户点断开」会把寄存的尾巴静默 purge（0 记账）。**

| 项 | 结果 |
| --- | --- |
| 阻断（必须改才能合） | **0** |
| 应修（S2，建议合入前处理） | 3 |
| 建议（S3） | 5 |
| 备注（S4） | 5 |
| `npm test` | **818 tests / 815 pass / 3 fail**，3 条失败名与基线完全一致 |
| 基线对照（025b8b5 解包副本） | 810 tests / 3 条同名失败（另 3 条 EOL 用例需 `.git` 目录，副本里必然失败，见 §2.8） |
| `build-client` | `already up to date`，`client.js` 无 diff |
| 变异 | 自述 6 组 **6/6 逐条重现**；我加的 2 组覆盖率探针 **2/2 全绿（= 无用例守着）** |

## 1. 基准与哈希（发布基准哈希）

评审前后逐文件校验（`Get-FileHash -Algorithm SHA256`），**6 次变异逐次还原后与评审前完全一致**：

| 文件 | SHA256（评审前 = 评审后） |
| --- | --- |
| `host/read-backpressure.js` | `6AFF299FC92B4923D0588EDA60F1900F738B63A78E384E6BAFE68D53D8B1936F` |
| `host/stream.js` | `EC743EBFF60826CDFA14416CACD211F33A942708B2F1560EB8C596A586DF7DD1` |
| `host/serial-session.js` | `351E276A16F5F079D914E665D4EB49D1CE92A6631DED48F4687DEBE9F1A46197` |
| `host/serial-service.js` | `FF7671AD6EAF9EDE0F6F42D7C4785D389CF306F4F318CEAC55A1D8532A083878` |
| `host/serial-transport.js` | `38B056B9BF6B211382011FCD32D9FEB1F32EFFEBDADB781CF4405CC2DF30AB6A` |
| `host/serial-worker.js` | `AD5ED816E784F7A2BB422B724B24D1E4EC46ACEF570EE38467C8B01B5F04CB48` |
| `test/source-backpressure.test.mjs` | `8746CEA3AF753DF8584D2881761388A3F96A09F098F5758AD380BF6469063D85` |
| `test/child-transport.test.mjs` | `C8087485E45081781DBFAD7FF0E56CC8E63D057714DF8A901A32FE0C8F4D9C06` |
| `scripts/bench-serial-read-backpressure.mjs` | `52B8501651617537016380B0371E838CFA808AFD8BF38CA1AFAA045758025989` |

- `git diff --stat`（不含 3 个未跟踪新文件）：6 files changed, 380 insertions(+), 17 deletions(-)
- `git status --porcelain` 评审结束时只有上述 9 个文件（我先落了一份临时变异脚本在仓库里，评审结束已删除，未留痕）

## 2. 逐条核对

### 2.1 回压真的不丢（重点）—— 条件成立，但判据的严密性不够（S2/S3）

**（a）「暂停期间读到字节恒为 0」是怎么判定的**

判据是 `session.getStats().totalBytes`（`host/serial-session.js:1012-1016` → `1451-1459`），这是**已装配成行的字节**，既不是「`onData` 不再触发」，也不是「传输层没读到字节」。两层缺口：

1. **替身自证**：用例 2 的假传输 `DriverBufferedTransport.deviceWrite()`（`test/source-backpressure.test.mjs:117-131`）自己检查 `this.paused`，暂停期间根本不调用 `dataListener`。所以「字节为 0」是在验证**替身自己的 if**，对真 `SerialPort.pause()` 没有任何约束力。
2. **半行漏计**：`totalBytes` 只累计已终止的行（`LineAssembler` 把未结束的半行留在 `#buffer`）。我实测（探针 D）：送进 300 字节无换行的 chunk 后 `totalBytes` 仍是 0，补 `\r\n` 后才变 300。也就是说「读到 0 字节」排除不了「读到了半行」。

好在这两处缺口不影响本次结论：`#handleData`（`1012-1016`）是唯一入口，只要传输层不 deliver 就没有输入。**我把它补到传输层实测了**（开发没做，这正是缺口所在）：

| 我的探针（真 `SerialPortTransport` + 真 Node `Readable` + 显式 driver 队列模型） | 结果 |
| --- | --- |
| pause 后 20 批 × 16 KiB 全塞设备侧 | `data` 监听 **0 次触发**；驱动队列停住 **65 472 B**；第 17 批起溢出 **16 368 B**（容量 64 KiB） |
| resume 后 | 停住的 **16 批一次交回**，队列清零 |
| 结论 | `pauseReading()` 真的调了 `port.pause()`（`pauseCalls=1`）、真的停了交付、`resumeReading()` 真的把停住的字节读出来 —— 这是「不丢」的机制性证据，而不是替身自证 |

同时它也说明：「暂停容量」是硬约束（我的模型 64 KiB 就溢出了 16 KiB），`PAUSED_READ_CAPACITY_BYTES = 68 KiB`（`host/read-backpressure.js:31`）是**推断值**，自述 §6.1 已如实声明；真机若更小，丢得比告警更早。

**（b）恢复后读回 312 KiB 与设备写入的对应关系**

我复跑 bench 4 次，与自述一致：暂停时 `bufferedAmount≈1030.4 KiB`、`framesSent=19`、驱动 0 B；恢复后 `lastEpisode = {pausedMs: 306–318, bytesRead: 0}`、`driverOverflowBytes=0`、`pauseCount/resumeCount=1`、`holdCountAfter=0`。暂停期间驱动缓冲从 0 线性涨到 ~320 KiB 的那段，自述 §5.2 的时序表我只核了端点（暂停时刻 0 B、恢复前 320.3 KiB），**未逐步复刻**，但形态与我的探针一致。

**（c）13000 进 → 13000 出 的测法是否严密**

不绕开中间层——`receivedLines()`（`test/source-backpressure.test.mjs:276-284`）数的是 **ws 层实际发出的** `data`+`snapshot` 帧里的行数，这正是「客户端收到了多少」。但：

- 只比**总量**，不比序列/内容：若「重复 N 行 + 丢 N 行」同时发生，等式仍成立；
- 把 `snapshot` 行也计入等式，靠「本次运行中途恰好没有快照」才成立（用例 1 订阅时快照 0 行）；
- bench 同样（`scripts/bench-serial-read-backpressure.mjs:217-229`）。

→ 建议（S3）改成比对行文本序列或一个运行校验和，并把 snapshot 行排除在等式外。

**判定：暂停语义成立、暂停期间不丢（在容量内、未超安全窗口时）成立；但「不丢」的用例强度不够，补一条传输层用例即可闭环（S2-1）。**

### 2.2 水位与回滞 —— 有依据；1 MiB 合理，**2 MiB 是退步**

- **4 个满帧的依据**基本成立，但口径要打折：`MAX_PENDING_DATA_BYTES = 256 KiB`（`serial-session.js:26`）量的是**行文本字节**（`#appendLines` 用 `Buffer.byteLength(line.text)`），而水位量的是 `bufferedAmount`（JSON + 行 id/hostTime 的**线上字节**）。一「满帧」在线上明显大于 256 KiB（按 1.2–1.4× 估），所以「1 MiB = 4 个满帧」「离 8 MiB 还有 28 个满帧」都是上限口径的估算；真实余量约 20 帧出头，仍然绰绰有余。
- **没有回滞抖动（结构上保证）**：`readBackpressureTransition`（`read-backpressure.js:57-62`）是纯函数——暂停态只有 `≤256 KiB` 才 `resume`，放开后只有 `≥1 MiB` 才 `pause`，中间 **768 KiB 是死区**。恢复瞬间最多一次冲进「驱动里攒下的那点字节」（几十 KiB 量级），远小于死区。用例 2 进一步断言一次停摆 `pauseCount=1 / resumeCount=1`，bench 也一致。**唯一缺的**是用例没有专门跑「反复穿越阈值」，但纯函数用例锁住了三态边界（`HIGH-1 / HIGH / LOW+1 / LOW`），等价守卫在。
- **为什么高水位不设更高（例如 2 MiB）**：高水位越高，需要排空的滞回带（HIGH−LOW）越大 → **单次暂停越久**；而暂停能吸收的量只有 `68 KiB ÷ 码率`（115200→6.0 s、921600→0.76 s、5 Mbaud→139 ms，`read-backpressure.js:45-49`）。抬高高水位等于让每次暂停都更长，只会更容易溢出，不会更安全（8 MiB 闸门还有 7 MiB 余量，本来就不缺水位的空间）。**结论：1 MiB 不需要改，2 MiB 不是更安全而是更危险。**

### 2.3 按会话隔离 —— 成立；一处跨「会话 close/open」的状态错位（S4-9）

- **键**：`ws-N`（`stream.js:156`，每次升级自增），记在会话自己的 gate 上（`read-backpressure.js:129-142`）；不同会话是不同 gate 实例，所以隔离成立。变异 M2（把 `setConsumerBackpressure` 改成按住「最近活跃会话」）**只红用例 3**，证明用例真的在守这条。
- **多次暂停/恢复不欠账**：`hold` 用 `Set`，重复 hold 返回 false 不计第二次；`release` 只在最后一个按名走掉时 `resume`；`reset()` 全清（`156-160`）。bench 与用例 2 都验到 `pauseCount=resumeCount=1`、`holdCountAfter=0`。
- **错位**：`reset()`（会话 `close()`，`serial-session.js:762`）清空 holds，但 `stream.js` 侧的 `readPaused` 仍是 true（只在 `cleanup` 里清，`stream.js:207`）。若同一条 ws 跨「会话关闭→重开」继续存在，这条连接以后再也不会 `hold`（要等它自己降到低水位触发一次 release）。当前客户端重开会新开 ws，故现网不触发，记为 S4。
- 同会话多 viewer 共享一个物理口（自述 §6.3 已写）：一个停摆另一个也停收，物理上无法只暂停一部分读，可接受。

### 2.4 收尾路径 —— 五条对，**「会话 close 时读出而非丢弃」不成立**（重点）

| 路径 | 代码 | 判定 | 证据 |
| --- | --- | --- | --- |
| ws 断开（关面板 / 连接断） | `stream.js:201-215` → `releaseReading` → `resume` | ✅ 恢复 + 按名撤净 + **停住的字节被读出** | 我的探针 C：会话行数 9000 → 9500、驱动队列清零、`purge=0`；变异 M3 红用例 4 |
| 切标签 | 客户端切标签**不断 ws**，本卡不触发 | ⚪ 不适用 | 自述把它列为一条收尾路径口径不准（S4-13） |
| `close()` | `serial-session.js:762` `reset()` → resume → 释放端口 | ✅ 不残留暂停、holds 清 | 用例 4 第三段 |
| 宿主 `dispose` | `serial-service.js:1151-1170`：`session.dispose` 不存在 → `close()` | ✅ 同 `close()` | 代码路径核实（间接覆盖） |
| 烧录 `suspendForFlash` | `395-420` → `#releaseTransport` → `#detachTransport`(`947` `detach()`)；`resumeAfterFlash`(`482`) → `#setState('connected')`(`1607`) → `reapply()` | ✅ 烧录期间不暂停、holds 保留、回来立刻重新按住 | **代码正确但零用例**（S4-12） |
| 重连 | `serial-session.js:1607` `reapply()` | ✅ 同上 | **零用例**（用例 4 的「重连」是新 ws + 未暂停态） |

**关键分歧：「关闭时驱动缓冲里的字节必须被读出而不是丢弃」只对 ws 断开成立，对会话 close 不成立。**

- 生产 `SerialPortTransport.close()`（`serial-transport.js:296-298`）先 `resumeReading()`，紧接着 `#closePort`（`339-340`）→ `#discardReceive`（`417-434`）→ `port.flush()` = **PurgeComm(PURGE_RXCLEAR)**，把驱动里已收到但还没交出的字节丢掉。这是既有卡 `U-serial-close-rx-abort` 的明确语义（`409-415` 注释：「Disconnecting means *let go now*…the tail is deliberately lost」）。
- 我的探针（真 `SerialPortTransport` + driver 队列模型）：

| 场景 | 停住字节 | purge | 实际交回会话 | 记账 |
| --- | --- | --- | --- | --- |
| 暂停中 `transport.close()`（探针 B） | 12 300 B | **12 300 B** | **0 行** | — |
| 暂停中 `session.close()`（探针 E） | 41 000 B | **41 000 B** | `totalLines` 9000 → **9000（不动）** | `droppedLines` 0 → 0，**无 dropped 帧** |
| 暂停中 ws 断开（探针 C） | 41 000 B | **0 B** | 9000 → **9500 行** | 正常 |

- 与「断开即冻结」卡的交集：冻结卡的重拉对账用 `snapshot.droppedLines` 的增量判 `missing`（`client-src/model/serial-log-model.js:1427-1443`）。这段字节**没记账** → `dropDelta = 0` → 落到 `unknown`（只说「可能有」、不给数字）。**不打架，但把「可解释的丢弃」变成了「不可解释的丢弃」**，而且量级被本卡放大了：以前断开时驱动里常态只有几百字节，现在最多是整个暂停容量（模型里 41 KB）。
- → **S2-2**：会话 `close()` 且 `paused === true` 时至少记一笔（`dropped`，cause 例如 `read-paused-purge`、`estimated:true`），或把「暂停中手动断开 = 丢尾巴」写进文档与面板文案；`serial-transport.js:297` 那句「暂停中的流不应该影响 close 与积压丢弃」读起来像「会读出」，与实际相反，建议一并改词。

### 2.5 子进程传输的 IPC 时序 —— 顺序对；「已生效」无保证，且这条链路零覆盖

- **先 flush 再 pause**：`serial-worker.js:179-189` 是 `dataBatcher?.flush()` 然后 `port?.pause?.()`，`DataBatcher.flush()`（`data-batcher.js:71-85`）同步 `send`，同一 IPC 顺序 → 边界干净，「暂停之后的字节全部停在驱动里」。✅ 代码顺序可核。
- **父进程返回值的含义**：`ChildProcessSerialTransport.pauseReading()`（`serial-transport.js:849-860`）只要 `child.send` 成功就 `return true`，**没有 ack、没有能力协商**。旧 worker（不认识 `pauseRead`）会静默忽略 → 父进程与会话都认为「已暂停」，实际没停，表现为告警乱报或不报。建议 worker 在 `open` 消息里带能力位，或回一个 `pauseRead-result`（S3-8）。
- **崩溃/退出不泄漏**：`#handleChildExit`（`945-949`）清 `#readingPaused` 并 `#notifyClose`（`962`）→ 会话 `#handleClose` → `#detachTransport` → `gate.detach()`。child 用例断言进程死后 `pauseReading()===false`。✅
- **覆盖为零**：我加的探针 M7 把 `dataBatcher?.flush()` 删掉，**23 条用例全绿**（S2-3）。现有的 child 用例只断言消息「发出去了」，没碰 worker 端。
- **范围**：生产 `index.js:44` 用进程内 `SerialPortTransport`，子进程传输只走默认工厂（`serial-service.js:94`）与测试，所以优先级中低。

### 2.6 单帧硬上限 —— **切帧，不丢行，不截断大行**（正确）

- `splitDataFrame`（`serial-session.js:1642-1668`）按行数 + 字节双上限切；用例 6：单 chunk 10000 行 → ≥5 帧、每帧 ≤2000 行 / ≤256 KiB、行数合计 10000；变异 M5 红。✅
- **大行不截断**：`while (end > start + 1 && bytes > byteLimit)`（`1652-1656`）保证至少留一行 → 单行超 256 KiB 时独占一帧，不会被切。
- 小瑕疵（S4-10）：`lineBytes?.[index] ?? 0`（`1653`）在缺参数时静默绕过字节上限，建议缺参直接抛，免得将来新增调用点忘传（M5 正是靠改调用点才红）。

### 2.7 溢出告警 —— 口径自洽、不重复计数；「至少约」在驱动更小时明显低估

- **判据**：`lostBytes = 码率/10 × excessMs`，`excessMs` 是**本次新增**的超出窗口时长（`read-backpressure.js:225-248` 的增量口径），行数 = `lostBytes ÷ 本会话实测平均行长`（`totalBytes/totalLines`，`serial-session.js:986-1005`）。
- **我按公式独立复算一致**（5 Mbaud + 1 KiB 驱动，与用例 5 同参数）：`pausedMs=144, safePauseMs=139, excess=5 ms → 2500 B ÷ 80 B/行 = 32 行`，告警 `count=32`、`estimated=true`、`total=32`、message 一致。
- **自述里的 47 行在本仓库同一场景复算不出来**：我得到 32；47 需要 ≈7.5 ms 超出或 64 B/行的平均行长。自测记录 §5.5 没写这个分母，属可复核性缺陷（S4，并入 S3-5）。
- **不重复计数** ✅：`dropped` 帧不进 `streamSeq/streamLines`（`stream.js:31-43`），客户端 `streamGapLines` 与 `droppedLines` 是两本账（`client-src/model/serial-log-model.js:1245-1250` vs `1386-1416`）。我这轮只出现 1 帧 `cause=read-paused-overflow`，`streamDroppedLines` 无增量。
- **「至少约」的强度**：模型假设链路能吸收 68 KiB；真实驱动更小（用例就是 1 KiB）时，暂停一开始就在丢。我这轮告警说 32 行，而该时刻驱动侧**实际已丢 15 376 B（≈192 行）**。字面上「至少 32」成立，但用户会把 32 当量级。建议文案改成「超出安全窗口的这段时间内约 N 行」，或直接按整个 `pausedMs` 估（S3-5）。
- **取舍建议**（S3-6）：窗口到点**不自动放开**，开发给的理由是「两条路都丢数据」。不完全对：不放开 = 丢在驱动里，**不可恢复、只能估算**；放开 = 丢在 8 MiB 闸门，**环形缓冲里还在、重连快照能补回**（背压卡口径）。对 ≥921600 bps 的长停摆，自动放开损失更小。改动只在 `#armOverflowTimer` 一处，建议评估。

### 2.8 没有回退 —— 成立

| 项 | 基线 | 改后 | 判定 |
| --- | --- | --- | --- |
| 总用例数 | 810 | **818**（+8 = 7 + 1） | ✅ 与预期一致 |
| 通过 / 失败 | 807 / 3 | **815 / 3** | ✅ |
| 失败项 | ① architecture L0 ② locale metadata ③ docs/DETAIL.md | 完全同名 3 条 | ✅ |
| `build-client` | — | `already up to date`，`client.js` 无 diff | ✅ |
| 33 ms 合帧 | `DEFAULT_DATA_FLUSH_INTERVAL_MS = 33`（`serial-session.js:21`） | 原值未动 | ✅ |
| 8 MiB 兜底闸门 | `stream.js:14` `MAX_WS_BUFFERED_BYTES = 8 MiB` | 原值未动（只补注释 + 每帧 `checkWatermark`） | ✅ |

基线复现方法：`git archive 025b8b5` 解包到临时目录 + 把 `node_modules` 建成 junction 后跑 `npm test` → 810 tests。里面有 3 条额外失败（`.gitattributes` / EOL / 被跟踪文件），原因是副本里没有 `.git`，它们走 `git check-attr` / `git ls-files`（`test/encoding.test.mjs:133-159`），属复现方法副作用、不是本卡回退。三条真正的基线失败也确实是环境缺文件（`docs/` 只有两张 png）。

### 2.9 卡片前提错误的处置 —— **我复核认同「不缩小容量、只补硬上限」**

- `LogRingBuffer` 默认 **100 000 行 / 32 MiB**（`host/log-ring-buffer.js:1-2`），`SerialSession` 构造默认同值（`244-245`）；**2000 行**是 client 窗口 `MAX_LOG_LINES`（`client-src/lib/model-constants.js:55`），**256 KiB** 是单帧上限（`serial-session.js:26`），外加 Host 快照预算也是 2000 行（`serial-session.js:27`）。
- 所以卡片说的「环形缓冲 2000 行 / 256 KB」是把三处不同的东西混成一个口径；照它「加大到 2–5 万行」等于把 10 万行**缩小**。处置正确：不动容量、把从未真正生效的「一帧最多 2000 行 / 256 KiB」补成硬上限（`splitDataFrame`），并把依据写清。
- 补充：卡片真正想要的「看到更多行」在 `client-src`，本卡边界内确实动不了；「原始字节落盘」独立开卡的建议也成立（需要读盘接口 + 历史面板 + 磁盘上限），不属本卡。

## 3. 问题清单

### S2（应在合入前处理；均不阻断语义正确性）

1. **生产的 `SerialPortTransport.pauseReading()` 零用例**。`host/serial-transport.js:495-511`；变异 M8 把它改成 `return false`，**23 条用例全绿**。这是整张卡「暂停真的发生」的唯一生产实现，必须有用例守着。建议用「假 port（真 `Readable`）+ 真 `SerialPortTransport`」，断言：`port.pause()` 被调、暂停期间 `onData` 不触发、`resume()` 后停住的字节原样交回（§5.2 A 的写法即可）。
2. **暂停中会话 `close()` 把尾巴静默 purge、且 0 记账**。`host/serial-transport.js:296-298` + `339-340`/`417-434` 与「回压不丢」的承诺边界冲突；实测 purge 12 300 / 41 000 B，0 行进会话、`droppedLines` 0→0。建议记一笔 `dropped`（`cause=read-paused-purge`）或把语义写死进文档/文案，并修 `297` 那句误导性注释。
3. **worker 的 `flush → pause` 零用例**。`host/serial-worker.js:179-189`；变异 M7 删掉 `dataBatcher?.flush()` 全绿。建议加一条能证明「flush 的 data 消息先于 pause 生效」的用例（现有 child 用例只验消息发出）。

### S3（建议）

4. 用例 2 的「暂停期间 0 字节」判据换成传输层直接观测（替身记录 `dataListener` 调用次数 / `onData` 计数），否则仍是替身自证（见 2.1）。
5. 溢出告警：文案把「至少约 N 行」改成「超出安全窗口的这段时间内约 N 行」，并公布分母（平均行长）；自述的 47 行复算不出（见 2.7）。
6. 安全窗口到点改为「先 resume 再告警」，把「不可恢复的驱动侧丢失」换成「可从环形缓冲补回的闸门丢帧」（见 2.7）。
7. 13000→13000 建议比序列/校验和，并把 `snapshot` 行排除在等式外（现在靠「中途没有快照」才成立，见 2.1c）。
8. 老 worker 不认识 `pauseRead` 时无 ack / 能力位，父进程乐观返回 true（`serial-transport.js:849-860`）。

### S4（备注）

9. `reset()` 后 stream 侧 `readPaused` 仍为 true → 同一条 ws 跨会话 close/open 不再 hold（见 2.3）。
10. `splitDataFrame` 的 `lineBytes?.[index] ?? 0` 静默兜底（`serial-session.js:1653`）。
11. 「1 MiB = 4 个满帧」是行文本口径，线上字节更多（见 2.2）。
12. 烧录 `suspendForFlash` 与「重连 `reapply()`」两条路径**代码正确但零用例**（见 2.4）。
13. 自述把「切标签」列为一条收尾路径，实际客户端切标签不断 ws，口径不准。

## 4. 变异（每组只改一处；跑 `test/source-backpressure.test.mjs` + `test/child-transport.test.mjs` 共 23 条；改完原样还原并核 sha256）

| # | 变异 | 改法 | 通过/失败 | 红的用例 | 与自述 |
| --- | --- | --- | --- | --- | --- |
| M1 | `no-pause` | `#pauseTransportReading()` 直接 `return false` | 18 / **5** | 用例 1、2、3、4、5 | ✅ 一致 |
| M2 | `no-isolation` | `setConsumerBackpressure` 改成按住「最近活跃会话」 | 22 / **1** | 用例 3 | ✅ 一致 |
| M3 | `no-cleanup` | 去掉 `cleanup()` 里的 `pushBackpressure(false)` | 22 / **1** | 用例 4 | ✅ 一致 |
| M4 | `no-overflow-warning` | `onOverflow: null` | 22 / **1** | 用例 5 | ✅ 一致 |
| M5 | `no-frame-cap` | `splitDataFrame(lines, null, bytes, 0)` | 22 / **1** | 用例 6 | ✅ 一致 |
| M6 | `high-watermark-too-high` | 高水位 = `32 * FRAME_BYTES`（8 MiB） | 20 / **3** | 用例 1、5、7 | ✅ 一致 |
| M7 | **覆盖率探针：worker 不 flush** | `serial-worker.js` 删掉 `dataBatcher?.flush()` | 23 / **0** | **无** | 自述未覆盖 |
| M8 | **覆盖率探针：生产传输不暂停** | `SerialPortTransport.pauseReading()` 开头 `return false` | 23 / **0** | **无** | 自述未覆盖 |

每组还原后 `Get-FileHash` 与评审前一致（§1），`restored=True`。M7/M8 全绿不是好事——它说明这两处生产代码删掉也没有用例会发现。

## 5. 实测与复现

### 5.1 bench 复跑（4 次，`node scripts/bench-serial-read-backpressure.mjs`）

| 项 | run1 | run2 | run3 | run4 |
| --- | --- | --- | --- | --- |
| 触顶暂停时刻 | 527 ms | 527 ms | 528 ms | 534 ms |
| 暂停时 `bufferedAmount` | 1030.4 KiB | 1030.4 KiB | 1030.4 KiB | 1030.4 KiB |
| 暂停持续 | 310 ms | 307 ms | 316 ms | 313 ms |
| 暂停期间读到字节（`lastEpisode.bytesRead`） | **0** | **0** | **0** | **0** |
| 写 / 收行数 | 13000 / 13000 | 同 | 同 | 同 |
| `streamDroppedLines` / `Frames` | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 |
| `pauseCount` / `resumeCount` / `holdCountAfter` | 1 / 1 / 0 | 同 | 同 | 同 |
| 驱动溢出字节 | 0 | 0 | 0 | 0 |

（`paused` 快照里 `driverPendingBytes=0`、`framesSent=19`，与自述 §5.2 端点一致。）

### 5.2 独立探针（真 `SerialPortTransport` + 真 Node `Readable` + driver 队列模型；临时脚本，未入库）

| 场景 | 结果 |
| --- | --- |
| A 传输层暂停是否真停 | `pauseReading()=true`、`port.pause()` 调用 1 次、暂停期间 `data` 触发 **0** 次、堆在驱动 65 472 B / 溢出 16 368 B；resume 后停住字节一次交回、队列清零 |
| B 暂停中 `transport.close()` | 停住 12 300 B → `flush` purge **12 300 B**、交回 **0 B** |
| C 暂停中 ws 断开 | 停住 41 000 B → 会话行数 **9000 → 9500**、`purge=0`、`paused=false`、`holdCount=0`、`lastEpisode.bytesRead=0`、重连快照 2000 行 |
| D 半行是否计入 | 300 B 无换行 chunk → `totalBytes` 仍 **0**；补 `\r\n` 后 **300** |
| E 暂停中 `session.close()` | 停住 41 000 B → purge **41 000 B**、`totalLines` 9000 → **9000**、`droppedLines` 0 → **0**、**无 dropped 帧** |

### 5.3 告警复算（5 Mbaud + 1 KiB 驱动，与用例 5 同参数）

```json
{ "type": "dropped", "count": 32, "total": 32, "cause": "read-paused-overflow",
  "estimated": true, "pausedMs": 144, "safePauseMs": 139,
  "message": "读取已暂停 144ms，超过驱动缓冲可吸收的 139ms，至少约 32 行可能已在设备/驱动侧丢弃（按码率与实测平均行长估算）" }
```

复算：`excess=5 ms`、`lostBytes=5 × 500 = 2500 B`、`平均行长=80 B`、`ceil(2500/80)=32` ✅。同刻驱动侧真实溢出 15 376 B（≈192 行）→ 「至少约」是弱下界。

### 5.4 复现命令

```bash
npm test                                                              # 818/815/3
node --test --test-isolation=none test/source-backpressure.test.mjs    # 7 条
node --test --test-isolation=none test/child-transport.test.mjs        # 16 条
node scripts/bench-serial-read-backpressure.mjs                        # 13000/13000，exit 0
node scripts/bench-serial-read-backpressure.mjs 5000000 1024           # 模拟丢数据，exit 1（预期）
node scripts/build-client.mjs                                          # already up to date
```

## 6. 边界执行

- **未对真实串口读写**：全部用假传输层 / 假 port（真 `Readable`）+ 临时探针；没有打开任何 COM 口，没有启动或结束桌面端。
- **未改产品代码**：6 次变异 + 2 次探针全部还原，9 个文件的 SHA256 与评审前逐一相同（§1）；我落在仓库里的两个临时变异脚本已在评审结束前删除（`git status --porcelain` 只剩本卡 9 个文件）。
- **未碰 `client-src`**：本报告引用 `client-src/model/serial-log-model.js` 只为判定与「断开即冻结」卡的语义交集，不计入本卡改动；`client.js` 无 diff。

---

# 定点确认（复审返修：3 条必修）

- 复审人：苟德拜　复审对象：开发《补强报告》`U-serial-source-backpressure-补强报告.md` + 工作树当前内容（基线仍是 `025b8b5`）
- 复审范围：只核 3 条必修 + 没有回退 + S3-6 / S3-8 的处置，不重审全卡

## 结论

**闭环。** 三条必修都用「生产代码 + 真用例 + 变异会红」的方式闭上了：必修 1 的记账帧**确实在 `disconnected` 之前发出**、三个新字段**可复算**、`estimated:true` 与「约」的措辞没有夸大成精确值；必修 2 的两条新用例**真的走生产代码**，重做 M7/M8 探针**都红了**；必修 3 的判据换到原始字节层、序列比对能抓顺序错乱。

**1 条残留（S3，不阻断）**：`#accountPausedClose()` 在「暂停期间已有在途字节读进来、且读到的原始字节 ≥ 按基准算出的到达量」时，`max(0, arrived − bytesRead)` 会把估算抹成 0 并直接 `return`——**这时一条帧都不发，退回静默**（我用 32 KiB 在途字节复现，见 §R1.3）。另有 1 条同类路径（烧录 `suspendForFlash` / 端口丢失）仍然 purge 不记账。

## R0 实跑数字（本轮我自己跑的）

| 项 | 结果 |
| --- | --- |
| `npm test` | **827 tests / 824 pass / 3 fail**，3 条失败名与基线同名（architecture L0、locale metadata、docs/DETAIL.md） |
| `test/source-backpressure.test.mjs` | **12 / 12 通过**（原 7 + 新 5） |
| `test/serial-transport-pause.test.mjs` | **2 / 2 通过** |
| `test/serial-worker-read-control.test.mjs` | **2 / 2 通过** |
| `node scripts/bench-serial-read-backpressure.mjs` | 13000 行 / `digestExpected = digestReceived = e3db8327` / `firstMismatch = null` / `identical = true` / `deliveredWhilePaused = 0` / `pauseCount = 1` / `resumeCount = 1` / `droppedLines = droppedFrames = 0`，exit 0 |
| `node scripts/build-client.mjs` | `already up to date`，`client.js` 无 diff |
| 变异 | 6 组每组都按预期打红、**改完全部还原**（sha256 见 §R6） |

## R1 必修 1（暂停中关闭的 purge 记账）—— 闭环，含 1 条残留

### R1.1 顺序：账真的在 `disconnected` 之前

代码顺序（`host/serial-session.js`）：`close()` 开头 `#accountPausedClose()` → `reset()` → `#flush()` → `#releaseTransport()` → `#setState('disconnected')`。我抓到的**实际帧序**（同一连接、同一次 close）：

```
dropped:close-while-paused  →  data  →  data  →  state:disconnected
```

用例 6（`test/source-backpressure.test.mjs:624-627`）用 `purgeIndex < stateIndex` 断言了同一件事。顺序对了，客户端（含「断开即冻结」卡的重拉对账）能拿到数字再看到状态。

### R1.2 三个新字段可复算（两组重算）

| 场景（我跑的） | `pausedMs` | `bytesPerSecond` | `averageLineBytes` | `estimatedBytes` | `count` | 手算 |
| --- | --- | --- | --- | --- | --- | --- |
| 默认 stats 间隔（没跑满一个周期 → 退回标称码率） | 3 ms | 11 520 | 80 | 35 B | 1 | `round(11520×3/1000)=35` ✅；`ceil(35/80)=1` ✅ |
| stats 20 ms（量到实测吞吐 → 用它、封顶 68 KiB） | 137 ms | 8 200 000 | 80 | 69 632 B（= `PAUSED_READ_CAPACITY_BYTES`） | 871 | `8.2e6×0.137=1 123 400 → 封顶 69 632` ✅；`ceil(69632/80)=871` ✅ |

另：`total` 与 `stats.droppedLines` 同步增加（`0 → count`），`estimated === true`，message 里写「约 N 字节（约 M 行）」并公布基准与分母。

**两点可复核性说明（不影响闭环）：**

1. 补强报告 §1.3 的 **16 289 B / 251 行** 与 **68 KiB / 1 072 行** 在本仓库用例里复算不出来——同一场景我得到 **35 B / 1 行** 与 **69 632 B / 871 行**；差别来自报告那两组用的是「暂停 1.41 s、平均行长 ≈65 B」的自建场景（251×64.99≈16 289、1 072×64.99≈69 632，两个数本身自洽）。**同一笔账在平均行长不同时数字会变**，公开时请与场景参数一起给，否则读者按用例复算会对不上（这和第一轮「47 行」是同一类问题）。
2. `estimatedBytes` **不能只凭帧复算**：公式是 `min(容量, 到达量 − 暂停期间已读原始字节)`，而帧里没有 `bytesRead` 字段（只在 §R1.3 那种情形才有非零值）。建议把 `bytesRead` 也带进帧，三个字段就能完全自洽复算。

### R1.3 残留：有在途字节时，这笔账会**完全消失**（S3）

复现（真 `SerialSession` + 真 `SerialLogService` + 真 `stream.js`，传输层替身）：暂停后先 `deliverInFlight(32 KiB)`（模拟「暂停前已发出、暂停后才返回」的那次读），再往驱动里写 3 批，然后 `close()` →

- 结果：**没有任何 `close-while-paused` 帧**（`find()` 返回 `undefined`）；
- 原因：`arrivedBytes = 11520 × 3 ms ≈ 35 B`，`max(0, 35 − 32768) = 0` → `if (purgedBytes <= 0) return;`；
- 现实含义：`bytesRead > 估算到达量` 恰恰是「实际链路比基准快」的证据（USB CDC 上标称码率差 375 倍的例子就在报告 §1.3 里），这时恰恰最可能有字节停在被 purge 的驱动队列里，账却消失了——「断开即冻结」的对账又从 `missing` 退回 `unknown`。
- 建议（小改）：`if (episode.bytesRead > 0) bps = max(bps, bytesRead/pausedMs×1000)`，或至少在这一分支发一条 `count: 0 / estimated: true` 的说明帧（「暂停期间已读 N 字节，其余量级未知」），不要 `return`。

**同类路径（不在本轮必修，一并记下）**：`suspendForFlash()`（烧录）与设备丢失走 `#releaseTransport()` → `#detachTransport()`（先 `detach()` 把暂停状态清掉）→ `transport.close()`（purge），**只有 `close()` 记账**，所以烧录/掉线时暂停中的尾巴仍是静默丢弃。修法与必修 1 同形：在调用 `#releaseTransport()` 之前读一次 `currentEpisode()`。

### R1.4 「下界」表述是否诚实

- 代码帧：`estimated: true`，message 用「约」，**没有**「精确 N 字节」这类说法 ✅；`estimatedBytes` 受 `PAUSED_READ_CAPACITY_BYTES` 封顶，注释写清「超出部分在暂停期间已按溢出告警记过账，不重复算」——溢出账与 purge 账相加正好是到达量，不会重复计数，也不会漏。
- 报告：「仍取下界」（§1.3）与「设备降速/停发会高估」（§1.4）并列存在，两句都成立但需要一起读；建议 §1.3 那句改成「在设备按 ≥ 基准速率持续发送的前提下是下界」。没有发现「精确 4 MiB」式的夸大。

## R2 必修 2（两条生产链路补用例）—— 闭环

**（a）`test/serial-transport-pause.test.mjs`（2 条）走的是真生产代码**：真 `SerialPortTransport` + 真 Node `Readable`（`FakeSerialPort` 驱动队列 + `pump()`），断言 `port.pauseCalls === 1`（生产 `pauseReading()` 真的调到了 `port.pause()`）、暂停期间 `onData` 零触发且字节停在驱动队列、`resumeReading()` 后 `driverBytes = 0` 且交回内容与顺序一字不差、再次按住是新的暂停（`pauseCalls = 2`）；第二条用例把「close 会 purge 尾巴」钉在传输层（`flushCalls ≥ 1`、`purgedBytes > 0`、`chunks.length` 不变）。`nativePurge` 注入成 throw，绝不会碰 koffi/Windows API。
**不是替身自证**：判据链是「生产代码调 `port.pause()` → 模型据此不再泵」，生产代码不调就不可能通过。

**（b）`test/serial-worker-read-control.test.mjs`（2 条）**：真 `DataBatcher`（真合批）+ 直接驱动导出的 `applyReadControl()`，断言事件序必须是 `['send','pause']`、交出的字节含半行（`half-ahalf-b\r\nnext-partial`）、`pendingBytes = 0`、`resumeRead` 只 resume、非读取控制消息返回 false 且无副作用、缺 `port`/`batcher` 时不炸。

**（c）`applyReadControl` 抽取有没有改变 fork 行为 —— 没有**：`handleWorkerMessage()` 第一句就是 `applyReadControl(message, { port, dataBatcher })`（`serial-worker.js:165`），消息类型与其余分支互斥，提前 `return` 与原来同义；`open`/`close` 顺序变化不影响（类型不相交）。进程钩子与 `process.on('message', …)` 都在 `isWorkerEntry = typeof process.send === 'function'`（`59-64`、`221`）内，fork 时照旧注册、被测试 import 时不污染测试进程。`pauseRead` 早于 `open` 的竞态仍走 `?.` 空安全（与抽取前一致）。

**（d）重做 M7/M8 探针 —— 都红了**：

| 探针 | 改法 | 结果 |
| --- | --- | --- |
| N1（= 第一轮 M8） | `SerialPortTransport.pauseReading()` 开头 `return false` | ✅ 红 2 条（`serial-transport-pause` 全部） |
| N2（= 第一轮 M7） | `applyReadControl` 删掉 `batcher?.flush()` | ✅ 红 1 条（worker 顺序用例，事件序变成 `['pause']`） |

## R3 必修 3（「不丢」证据加严）—— 闭环

**（a）`#receivedBytes` 的覆盖口径**（`host/serial-session.js:192`、`1090-1095`）：

| 入口 | 计入 `#receivedBytes` | 判断 |
| --- | --- | --- |
| 串口 RX（所有传输层） | ✅ 唯一入口 `#handleData`（`#attachTransport` → `onData`），含半行、含重连后的设备重放 | 正确 |
| 烧录输出 `appendFlashOutput` | ❌ 走 `#appendLines` | 正确：不是设备 RX 字节，且烧录时端口已交出、不可能处于暂停 |
| 工作流事件 `appendWorkflowEvent` | ❌ | 正确 |
| TX 写入 | ❌ | 正确（purge 账只关心 RX） |
| 重连 | 累加量单调不清零，gate 用 `#bytesAtPause` 差值 | 正确；`#statsLastReceivedBytes` 在 `#startStats()`（`1639`）归零，实测吞吐按连接重算 |

**（b）序列比对能抓顺序错乱**：`firstMismatch()` 逐元素比 + `sequenceDigest()`（FNV-1a）+ 快照行单独统计并断言订阅快照为 0 行。**N6（`splitDataFrame` 每帧 `.reverse()`，总数不变、顺序变）→ 用例 1 红**，说明测法确实能抓「顺序错乱」而不只是「缺行」。bench 复跑 `e3db8327 / e3db8327 / firstMismatch null / identical true`。

**（c）半行用例确实证明旧判据会漏**：`deliverInFlight(半行)` → `deliveredBytes +20`、`getStats().totalBytes` 不变、恢复后 `lastEpisode.bytesRead = 20`。**N5（gate 的 `bytesRead` 退回 `#totalBytes`）→ 该用例红**，闭环成立。

## R4 没有回退

| 项 | 结果 |
| --- | --- |
| `npm test` | 827 / 824 / 3，失败名与基线同名（第一轮 818/815/3 → 本次 +9 条用例） |
| `build-client` | 无 diff |
| 水位 / 回滞 | `read-backpressure.js:19-23`：`FRAME_BYTES = 256 KiB`、`HIGH = 4×FRAME`、`LOW = FRAME`、`POLL = 100 ms`——**原值未动**（bench 仍在 1030.4 KiB 触顶、0 KiB 恢复） |
| 8 MiB 兜底闸门 | `stream.js:14` 原值 |
| 33 ms 合帧 | `serial-session.js:21` 原值 |
| 单帧硬上限 | `MAX_PENDING_DATA_LINES = 2000` / `MAX_PENDING_DATA_BYTES = 256 KiB`（`25-26`）原值；顺带把 S4-10 的 `lineBytes?.[index] ?? 0` 改成缺参按行文本现算（`1734-1739`），不再能静默绕过字节上限 |

## R5 S3-6 与 S3-8 的处置判断

**S3-6（安全窗口到点先 resume 再告警）—— 同意单独立卡，但必须真的立。** 理由：它改的是「暂停到什么时候为止」这条**对外行为**，会改写用例 7 的语义（告警时已经放开），也会改变面板上「已丢弃 N 行」的口径，混在本轮 3 条必修里会让这两张卡的验收边界互相污染。不过它不是可以烂尾的项：当前「到点不放开」等于**把可恢复的闸门丢帧换成不可恢复的驱动侧丢字节**，而这次补上的 purge 记账又进一步说明「驱动里那点字节是真会没的」；≥921600 bps 的长停摆会真的丢设备数据。建议那张卡把「到点放开 + 同一 `dropped` 口径告警」作为默认方案评估，改动仍只在 `#armOverflowTimer` 一处。

**S3-8（老 worker 无 ack / 能力位）—— 同意延后。** 生产入口 `index.js:44` 用进程内 `SerialPortTransport`，`ChildProcessSerialTransport` 只出现在 `SerialLogService` 的默认工厂（`serial-service.js:94`）与测试里；同一仓库里 worker 与父进程一起发布，不存在新旧混跑的正常路径。**前置条件**：一旦有入口真的启用子进程传输，必须先补能力位/ack，否则「父进程以为暂停、worker 静默忽略」只会在溢出告警上留下假象。

## R6 本轮基准哈希与还原核验

评审开始前与全部变异跑完后逐文件相同（`Get-FileHash -Algorithm SHA256`）：

| 文件 | SHA256 |
| --- | --- |
| `host/read-backpressure.js` | `85748147E185BBBA93D1771D7E41BBF9F2C35B715F9FD679B3B80063473D8778` |
| `host/stream.js` | `441936E7E374B514BB1E6FDDBF20A387A308675E074A73EB80326CD4EA872379` |
| `host/serial-session.js` | `95805F27E8465E82A294713999DCB8B7AC90F61C9E795E4D670501A79A7B3A22` |
| `host/serial-service.js` | `FF7671AD6EAF9EDE0F6F42D7C4785D389CF306F4F318CEAC55A1D8532A083878` |
| `host/serial-transport.js` | `A5E9630461D98668BDD683D116BE8B0968C078E20B8D21513089A8ED1BD88AC4` |
| `host/serial-worker.js` | `BAAC7D7FD7B6379DE09D34782633F674A0B5A447FA4ED919533819BC834ADE98` |
| `test/source-backpressure.test.mjs` | `E2264A0AF48A54015DDBCBF84AB90ADCCA87DF5ADE213AC287385772DF0AC959` |
| `test/child-transport.test.mjs` | `C8087485E45081781DBFAD7FF0E56CC8E63D057714DF8A901A32FE0C8F4D9C06` |
| `test/serial-transport-pause.test.mjs` | `792E1A9F0EF55E03DA753415E717F3F668CD90B65B7EA045701C4BF480BE2F2D` |
| `test/serial-worker-read-control.test.mjs` | `989CA675A6B7791868423939B375CDA2C9CBEAB820C8B7D018B8293FCB6207BF` |
| `scripts/bench-serial-read-backpressure.mjs` | `9860BACF1324FBA4C3EF9633CB63D31E64C9AD1CB26C0802DFC47B3F76C9BE23` |

本轮变异（每组只改一处，跑 3 个受影响用例文件；改完原样还原，`restored=True`）：

| # | 变异 | 通过/失败 | 红的用例 |
| --- | --- | --- | --- |
| N1 | `SerialPortTransport.pauseReading()` → false | 14 / **2** | `serial-transport-pause` 两条 |
| N2 | `applyReadControl` 删 `batcher?.flush()` | 15 / **1** | worker 顺序用例 |
| N3 | 删掉 `close()` 里的 `#accountPausedClose()` | 10 / **2** | purge 记账、实测吞吐基准 |
| N4 | `#estimateBytesPerSecond()` 永远返回标称码率 | 15 / **1** | 实测吞吐基准 |
| N5 | gate 的 `bytesRead` 退回 `#totalBytes` | 15 / **1** | 半行原始字节 |
| N6 | `splitDataFrame` 每帧行序反转 | 15 / **1** | 不丢 / 序列一字不差 |

`git status --porcelain` 复审结束时与开始时一致（6 改 + 5 新增，无残留临时脚本）。

## R7 本轮残留清单（1 条 S3 + 3 条口径）

1. **S3**：暂停中有在途原始字节（`bytesRead > 估算到达量`）时，`#accountPausedClose()` 被 `max(0, …)` 抹零后 `return`，**一条帧都不发**（§R1.3）。建议用 `bytesRead` 反推基准或发 `count: 0` 的说明帧。
2. **S3（同类路径）**：烧录 `suspendForFlash()`、端口丢失走 `releaseTransport → detach → close(purge)`，仍不记账（§R1.3 末）。
3. **可复核性**：`estimatedBytes` 缺 `bytesRead` 字段，无法只凭帧复算（§R1.2）。
4. **数字口径**：补强报告 §1.3 的 16 289 B / 251 行、68 KiB / 1 072 行 来自自建场景（1.41 s、≈65 B/行），与仓库用例（3 ms→35 B/1 行、137 ms→68 KiB/871 行）不是一回事，公开时要带场景参数。

