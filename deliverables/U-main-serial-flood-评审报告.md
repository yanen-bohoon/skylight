# U-main-serial-flood 评审报告

**评审人**：苟德拜（代码评审）
**评审对象**：`main` 上**已经存在的两个提交**（不是我方工作区改动）

| 提交 | 标题 | 规模 |
|---|---|---|
| `c6acdcd` | fix(serial): stop a flooding port from freezing the panel and its disconnect | 7 files, +397 / −16 |
| `cb2e371` | fix(client): drop the pending repaint timer on dispose | 2 files, +2 / −0（含生成产物 `client.js`） |

**基准**：`main` HEAD = `cb2e371`（父提交 `4dad5c8` 是修复前的状态）
**评审工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/review-main-flood`（分支 `yanen-bohoon/review-main-flood`，基提交正是 `cb2e371`）
**边界遵守**：未 commit、未 push、未动 `main`、未碰真实串口设备、未关/未重启 DSH 桌面端；所有临时改动已还原并发布基准哈希（§3.8）。
**证据目录**：`deliverables/evidence/U-main-serial-flood/`（bench 输出原文、探针脚本、变异记录、基线测试日志）

---

## 0. 一句话结论

方向对、代码逻辑能用，但**测试拦不住它的核心机制**：13 个变异里 6 个全绿存活，其中两个存活变异（`subscribe` 前置 flush、TX 前置 flush）我已用探针证明会真的破坏对外契约（新订阅者拿到重复行、TX 抢在 RX 前面）；提交信息里"洪水期间断开 0.7ms"这个数字复核不出来，而且量错了对象。**按我方"开发→评审→定点确认"的验收标准：退回（补测试 + 改说明）；代码本身可以继续留在 main 当止血。**

---

## 1. 结论

**退回** —— 3 条阻断，全部是"守门"与"说明"，不是运行期逻辑错误：

1. 他们声称的顺序保证（`subscribe`、TX/flash 前置 flush）**没有任何用例守门**，删掉即复发，且复发后果是可见的数据错误。
2. 节流机制的两个核心行为——"33 ms 到点会 flush"、"延迟 notify 会补一次重绘"——**零覆盖**：把 33 ms 改成 100000 ms、把延迟 notify 的 `#notify()` 删掉，**全套 752 条用例仍然全绿**。
3. 提交信息/自带 bench 的"洪水期间断开 0.7ms"**不可复核且被误读**：我实测 Host 侧 `service.close()` 修复前 0.9 ms、修复后 0.73 ms（无差别）；用户在面板里点"断开"的真实代价是 **0–105 ms 排队 + 60–88 ms 同步工作**，不是 0.7 ms。

同时把该说的好处说清楚（这些我都复核过，见 §3）：

- 帧率真的降了：`12,853 帧/秒 → 27 帧/秒`（同输入 0.65 MB/s），线缆字节 1.63 → 1.37 MB/s。
- 顺序在他们的实现里**确实成立**（探针实测：新订阅者只有 1 份行，TX 在 RX 之后）。
- 上限触顶**不丢行**：2000 行 / 256 KB 只是"提前 flush"，不是"丢弃"；丢行仍然只发生在 `LogRingBuffer` 且继续用 `dropped` 帧上报。
- 定时器**不空转**：只有攒到行才 `setTimeout`，`unref()` 了，五处出口都会 `clearTimeout`。
- `client.js` 与源码一致（跑构建脚本后无 diff），`npm test` 752/752 绿。

**对我方两张卡的决定建议**：两张都要合，且**渲染卡是必需的**——他们的修复把重绘**频率**降了约 2 倍，但**单帧成本一点没降**：同一台机器、同一输入，他们修复之后一次重绘仍然是 **69–80 ms（p95 ≈ 130 ms，最坏 149 ms，一次画 2000 行）**，我方分支是 **1.67 ms（201 行）**，差 ≈ 48 倍。详见 §4。

---

## 2. 问题清单

### 2.1 阻断（3 条）

#### B1 —— 顺序保证没有守门，删掉就复发（可复核的破坏）

| 守门点 | 位置 | 变异 | 结果 |
|---|---|---|---|
| 订阅前置 flush（承诺：快照已含未 flush 的行，不能再用 `data` 帧重放一遍） | `host/serial-session.js:462` | 删掉这一行 | **36/36 全绿（存活）** |
| TX/flash 前置 flush（承诺：先到的 RX 行必须先到达） | `host/serial-session.js:1364` | 删掉这一行 | **36/36 全绿（存活）** |

存活不等于无害。我用探针实测了这两个变异造成的行为（脚本：`deliverables/evidence/U-main-serial-flood/_review-order-guards.mjs`）：

```
出厂代码： {"check":"late-subscriber-duplicates","queuedLineOccurrences":1,"lateFrames":["snapshot"],"earlyDataFrames":1}
变异 D  ： {"check":"late-subscriber-duplicates","queuedLineOccurrences":2,"lateFrames":["snapshot","data"],"earlyDataFrames":1}
出厂代码： {"check":"tx-order","dataLineOrder":["rx-before-tx","TX"],"rxBeforeTx":true}
变异 G  ： {"check":"tx-order","dataLineOrder":["TX","rx-before-tx"],"rxBeforeTx":false}
```

也就是说：`serial-service.js:882-884` 文档里写着的契约（"The session emits its snapshot before any subsequent data/state frames"）**只靠这两行没被测试保护的 flush 撑着**。任何人重构 `subscribe` 或 `#appendLines` 都会静默制造"日志里同一行出现两次"或"TX 显示在它回显的 RX 之上"。

#### B2 —— 节流/延迟机制零覆盖（改坏了也没人发现）

| 变异 | 目标 | 结果 |
|---|---|---|
| A：`DEFAULT_DATA_FLUSH_INTERVAL_MS` 33 → 0 | `host/serial-session.js:20` | 36/36 全绿 |
| A2：33 → **100000**（测试期间 tick 永不触发） | 同上 | **全套 752 全绿** |
| M：延迟 notify 的 `setTimeout` 里删掉 `this.#notify()`（永远不会补重绘） | `client-src/model/serial-log-model.js:4194` | **全套 752 全绿** |

原因很直接：新增的三个 Host 用例都调 `session.flushPendingData()`（`test/serial-session.test.mjs:207-249`）绕过了定时器；客户端新用例只断言"一次 burst 只立即重绘 1 次"（`test/client.test.mjs:696`），从不等待那个延迟重绘落地。**结果：整套"合并 + 节流"机制里，唯一被守住的是"立即/延迟"这一半，另一半（到点真的会发/会重绘）完全裸奔。** 一个"永远不 flush"的实现能让面板在洪水期间永远停在旧内容上，而 CI 全绿。

#### B3 —— "洪水期间断开 0.7ms" 不可复核，且量的不是用户点的那一刀

- 数字来源是 `scripts/bench-serial-frame-rate.mjs` 里的 Host 侧 `service.close(session.id)`，**而且它先 `unsubscribe()` 再 close**，客户端根本没参与。
- 我实测同一脚本、同输入（0.65 MB/s，6 s）：

| | 帧/秒 | closeMs |
|---|---|---|
| 修复前（`host/serial-session.js` 取 `4dad5c8`） | 12,853 | **0.90 ms** |
| 修复后（`cb2e371`） | 27 | **0.73 ms** |

  `closeMs` 前后同量级（甚至修复前更快一点），**这个指标无法区分修复**。把它当成"点击延迟已经解决 0.7ms"的证据是错的。
- 客户端侧我另做了探针（`_review-click-latency.mjs`，用他们的 100 ms 节流 + 真实面板树重绘，900 行/秒 × 1000 字符）：

| 配置 | 重绘/秒 | 重绘均值/最坏 | 主线程占用 | 点击排队 avg / 最坏 | `closeSession` 同步段 |
|---|---|---|---|---|---|
| 带 100 ms 节流（现状） | 9.4–11.0 | 29.7–30.6 / 63.1–66.3 ms | 28.6–32.7% | 14.2–15.6 / **46.1–54.1 ms** | **59.9–60.0 ms** |
| 去掉节流（修复前的重绘节奏） | 21.5–21.7 | 30.2 / 134.4 ms | 62.4–65.4% | 26.7–32.3 / 78.5–**105.2 ms** | 62.7–**88.2 ms** |

  结论：节流把点击等待大致**减半**（这是真实收益），但用户点"断开"那一刻仍然要付 **几十毫秒**：先等一次在飞的重绘（≤ 105 ms，现状 ≤ 54 ms），再在点击回调里同步重建快照 + 立即重绘 2000 行（60–88 ms）。**不是 0.7 ms。** 提交信息这句必须改，否则会拿来当"渲染卡不必合"的依据。

### 2.2 建议（8 条，非阻断）

| # | 问题 | 位置 | 说明 |
|---|---|---|---|
| S1 | `cb2e371` 的提交说明与事实不符，且无测试 | `client-src/model/serial-log-model.js:3941` | 说明写"a throttled notify … would fire after the model unsubscribed"，但 `#publish` 开头（`:4170`）和延迟回调（`:4192`）本来就有 `#disposed` 守卫，dispose 之后**不会** notify；这行只是把定时器提前释放。变异 J（回退这一行）**全套 752 全绿**。建议改说明为"dispose 时提前释放待触发的 timer"，或补一条用例。 |
| S2 | 为测试在生产类上开了公开方法 | `host/serial-session.js:473-482` | `flushPendingData()` 的注释自己写着"Tests use it to keep their assertions synchronous"。这是纯测试入口（唯一调用方是 `test/*.mjs`），建议改名体现用途（如 `flushPendingForTest`）或只在 `--test` 下暴露，避免被生产代码误当成顺序 API 用。 |
| S3 | WS 背压静默丢帧，合帧后粒度变粗 | `host/stream.js:6,131-133` | `bufferedAmount > 8 MB` 时除快照外**静默丢弃**数据帧，而且 `dropped` 帧本身也会被一起丢。以前一帧 1 行，现在一帧最多 2000 行 → 卡一次可能静默缺 2000 行，且客户端没有任何断点检测（`client-src/model/serial-log-model.js:1076-1085` 只是 append）。建议在 host 记"被背压丢弃的帧数/行数"并在下一次 stats/snapshot 里带上。范围外，但合帧放大了它。 |
| S4 | 单帧上限是"软"上界 | `host/serial-session.js:1388-1392` | 上限是**整批 push 完之后**才检查，所以单次 `#handleData` 产出超过上限时仍会发出一个超上限帧。想要硬上界就得在 push 前按剩余额度切分。 |
| S5 | 非节流 publish 不更新 `#lastNotifyAt` | `client-src/model/serial-log-model.js:4173-4176` | 立即重绘后没有刷新时间戳，导致紧随其后的数据帧又满足 `now - lastNotifyAt >= 100` 立即重绘一次；每个 stats 帧（1 s 一次）后会多一次全天窗重绘。一行可修。 |
| S6 | `#setState` 早退路径跳过 flush，靠"早退不产帧"这个隐含前提 | `host/serial-session.js:1484-1487`（早退）vs `:1490`（flush） | 当前无害（早退不发任何帧），但一旦早退分支将来要发帧，顺序就破了。建议把 flush 提到早退判断之前，或在注释里写明这个依赖。 |
| S7 | 延迟重绘用整段间隔，不用剩余时间 | `client-src/model/serial-log-model.js:4188-4197` | 尾部那次重绘最多等满一个 `DATA_NOTIFY_INTERVAL_MS`（100 ms），不是"距上次 notify 还差多少"。实测水位：burst 结束后最坏 ~100 ms 才落屏（可接受，但应写进注释；暂停会话的"新增 N 行"计数同样被节流 ≤100 ms）。 |
| S8 | 自带 bench 复现不了它自己声明的 2.7 MB/s | `scripts/bench-serial-frame-rate.mjs:76-84` | 脚本用 5 ms 泵、每 tick 固定包数，实测只能喂到 **0.88 MB/s**（目标 2.7），所以"79/s at 2.7 MB/s"这个数字用仓库里的脚本复现不出来（我实测 32 帧/秒）。要么让泵按墙钟喂（像我方 `bench-log-render.mjs` 那样），要么把结论里的数字改成脚本真能喂到的档位。 |

### 2.3 顺带记录（不是问题，供后续合卡参考）

- **我方 `serial-close-fix` 与他们零文件冲突**：那张卡改的是 `host/serial-transport.js` / `serial-native-close.js` / `rpc.js` / `operation-result.js`，**不含** `host/serial-session.js`；唯一可能撞的是 `test/serial-session.test.mjs`（他们的改在 175–250、983–1050 行，我方新增在 775–860 行），文本上不冲突，但合完必须重跑该文件。
- 他们的 `close()` 只在开头 `#flush()`，`#setState('disconnected')` 再 flush 一次（`host/serial-session.js:723,734,1490`）——与我方"关闭前丢弃接收积压、超时不假释放句柄"是互补的，不冲突。

---

## 3. 复核记录（命令与数字）

### 3.1 环境与基线

```powershell
# 在 main 工作区（含被忽略的 docs/*.md，与开发者本地一致）
cd C:\Users\Administrator\Documents\projects\dsh-io-workbench
node --test --test-isolation=none "test/*.test.mjs"
# → tests 752 | pass 752 | fail 0 | duration 40365ms
```

> 注意：评审工作区（worktree）**缺 `docs/*.md`**（`.gitignore:26` 忽略 `/docs/*`，仓库只跟踪两张 png），所以直接在新 worktree 跑会有 **2 条 manifest 用例**因文件缺失失败（`docs/ARCHITECTURE.md` / `docs/DETAIL.md` 不存在）。我把 main 工作区的 29 个被忽略 `docs/*.md` 拷进 worktree 后重跑：**752/752 全绿**（`deliverables/evidence/U-main-serial-flood/tests-baseline-review-worktree.txt`）。这是环境问题，不是代码问题。

### 3.2 构建产物一致性（回归项）

```powershell
node scripts/build-client.mjs
# → client.js generated regions already up to date
git hash-object client.js      # → 0d5da2a162b732c8433f3dabc23fc6f8d48bb9d5（= HEAD 里的 blob）
git diff --stat                # → 空
```
`client.js` 与 `client-src/` 一致，**不产生新 diff**。

### 3.3 合帧正确性（逐出口核对）

| 出口 | 位置 | 是否先 flush | 判定 |
|---|---|---|---|
| `subscribe()`（先 flush 再发快照） | `host/serial-session.js:458-471`（flush 在 462） | 是 | ✅（但无测试，见 B1） |
| `#setState()`（state 帧） | `:1483-1505`（flush 在 1490） | 是 | ✅（有测试，变异 E 会红） |
| `#setState()` 同状态早退 | `:1484-1487` | 否（**不发帧**） | ⚠️ 靠隐含前提（S6） |
| `#emitStats()`（stats 帧） | `:1457-1459` | 是 | ✅（无测试，变异 F 存活） |
| TX/flash 行（非合帧路径） | `:1348-1373`（flush 在 1364） | 是 | ✅（无测试，变异 G 存活且可证破坏） |
| `getSnapshot()` | `:330-332` | 否 | ✅ 不发帧，不会重复/乱序；agent 工具可能比面板早 ≤33 ms 看到行，无契约问题 |
| `close()` / `#handleClose()` / `#handleTransportLoss()` / `#enterWaitingDevice()` | `:708-735, 934-958, 964-1000, 1002-1022` | 都先 `#flush()`（合帧）再 `#setState()`（再 flush） | ✅ |
| 错误路径 `#handleError()` | `:913-932` | 落到 `#setState('error')` → flush | ✅ |
| 上限触发 | `:1388-1392` | 立即 flush | ✅ |

**上限语义（重点问的那条）**：`MAX_PENDING_DATA_LINES = 2000` / `MAX_PENDING_DATA_BYTES = 256 KB` **不是丢弃策略**，只是"提前 flush"的阈值（`:1388-1392`）。真正的丢弃发生在 `host/log-ring-buffer.js`（保留最新、丢最旧、累计 `droppedLines`），并且仍然用 `dropped` 帧上报（`:1414-1419`；快照里也有 `droppedLines`，`:1436`）。所以**合帧本身不会让"日志少了却没有任何提示"**；但 WS 背压那层会（S3）。

**定时器空转/清理**：只在攒到行时才 `setTimeout(…, 33)` 并 `unref()`（`:1393-1398`），无数据时不存在空转；`#flushDataFrame()` 一开始就 `clearTimeout`（`:1402-1405`），而 `subscribe` / `#setState` / `#emitStats` / TX / `close()` 都会走到它。唯一漏洞：`close()` 在"已是 disconnected 且无 transport"时早退（`:717-721`），不 flush 也不清 timer——但那时不可能有 pending 行，**无实际影响**；不过变异 H（删掉 `clearTimeout`）全绿说明这条也没守门。

### 3.4 变异测试（13 个，全部实跑）

`变异 = 精确替换一处 → 跑测试 → 从 HEAD blob 重写还原 → `git hash-object` 核对`

| ID | 变异 | 测试范围 | 结果 |
|---|---|---|---|
| A | `DEFAULT_DATA_FLUSH_INTERVAL_MS` 33 → 0 | `test/serial-session.test.mjs`（36） | 🟢 **存活** |
| A2 | 33 → 100000（tick 永不触发） | **全套 752** | 🟢 **存活** |
| B | `MAX_PENDING_DATA_LINES` 2000 → 1 | 36 | 🔴 红 3 条（`a packet burst becomes one data frame…` / `a burst larger than the frame cap…` / `data frames carry assembled lines…`） |
| C | `MAX_PENDING_DATA_BYTES` 256 KB → 1 | 36 | 🔴 红 3 条（同上） |
| D | 删 `subscribe()` 的前置 flush | 36 | 🟢 **存活**（探针：新订阅者收到 2 份行） |
| E | 删 `#setState` 的前置 flush | 36 | 🔴 红 1 条（`close flushes a final partial line…`） |
| F | 删 `#emitStats` 的前置 flush | 36 | 🟢 **存活** |
| G | 删 TX/flash 的前置 flush | 36 | 🟢 **存活**（探针：TX 先于 RX） |
| H | 删 `#flushDataFrame` 里的 `clearTimeout` | 36 | 🟢 **存活** |
| I | 客户端 `DATA_NOTIFY_INTERVAL_MS` 100 → 0 | `client.test.mjs` + `serial-log-model-unit.test.mjs`（63） | 🔴 红 1 条（`a burst of data frames repaints once per interval…`） |
| J | 回退 `cb2e371`：dispose 不 `#clearNotifyTimer()` | 63 / **全套 752** | 🟢 **存活** |
| L | `dropped` 帧改成非节流 publish | 63 | 🔴 红 1 条（同一个 burst 用例） |
| M | 延迟 notify 的定时器里删掉 `#notify()` | **全套 752** | 🟢 **存活** |

**统计：6/13 存活。** 有守卫、且抓得住的有：上限（B/C）、state 帧顺序（E）、客户端 100 ms 立即重绘（I）、dropped 也算进节流（L）——这几条是"真守门"的。其余 6 条（A/A2/D/F/G/H/J/M）要么是"跟着实现写"的用例绕过了机制，要么根本没写用例。**判断：新增用例不是纯"跟着实现写"，但覆盖的是实现的一半（立即路径），另一半（延迟路径 + 顺序守卫）没覆盖。**

### 3.5 100 ms 节流的代价（实测）

- `getSnapshot()` **确实永不过期**：`#publish` 无论是否节流都先 `this.#snapshot = Object.freeze(this.#buildSnapshot())`（`:4169-4172`），只有 notify 被推迟。取快照耗时实测 **0 ms**（读缓存）。
- **不会出现"面板行数/字节数与状态栏不一致"**：状态栏数字来自 `stats` 帧，而 `stats` 走**非节流** publish（`:1099-1108`）；面板内容来自同一次快照重建。两者最多差 100 ms，不是数据不一致。
- **暂停/继续、过滤、搜索、清空、切换会话都不受 100 ms 影响**：全仓库只有两处 `#publish({ throttle: true })`（`:1083` data、`:1095` dropped），其余 120 余处都是立即 publish。**但**这些操作每次都要付一次"立即重建快照 + 立即全天窗重绘"，实测 **6–72 ms**（洪水期间，`publishSamples`，随缓冲增长而变慢）——这是**单帧成本问题，节流管不着**，正是我方渲染卡要解决的。
- **点击"断开"的延迟**：见 §2.1 B3 的表（现状 60 ms 左右同步 + 46–54 ms 排队，最早一次探针测到 77 ms）。
- **与 `cb2e371` 的关系**：dispose 清掉待重绘 timer 之后，**没有**别的路径会在卸载后触发重绘——`#pollTimer`/`#presenceTimer` 在 dispose 里 `#stopSessionPolling`/`#stopPresenceTicker` 清掉，`#publish` 与延迟回调都有 `#disposed` 守卫。所以 `cb2e371` 是"多一层保险"，不是修真实泄漏（故建议 S1）。

### 3.6 契约

- **频率变化算不算契约变更**：不算。契约文档写的是**顺序**不是频率（`host/serial-service.js:882-884`："emits its snapshot before any subsequent data/state frames"），帧类型集合也没变（`snapshot`/`data`/`state`/`stats`/`dropped`）。
- **客户端是否假设"一帧一行"**：不假设。`frame.lines` 一直按数组处理（`client-src/model/serial-log-model.js:1076-1085`），`pendingLineCount += incoming.length` 也是按条数累加；老客户端同样只做数组拼接，所以"新 Host + 老 Client"仍兼容。
- **snapshot 与增量帧的重复/丢失边界**：出厂代码**严格**（探针：1 份；`lateFrames = ["snapshot"]`），靠的是 `subscribe` 的先 flush；这条边界**没有测试**（B1）。
- **`dropped` 计数有没有消费者**：有。客户端 `:1087-1097` 写入 `record.droppedLines`，面板头部显示（`:3607` `droppedLines: …`），`host/agent-tool.js:189` 也透出。合帧后 `dropped` 最多晚 33 ms、且每帧最多带一次计数，语义没变。

### 3.7 四条铁律

| 铁律 | 结论 |
|---|---|
| 改动最小 | ✅ 7 个文件（含生成产物 `client.js`）+ 1 个新 bench 脚本；`cb2e371` 只有 1 行源码 + 1 行产物。无顺手重构。 |
| 注释只讲为什么 | 🟡 大体合格（讲 USB CDC 64 字节包、为什么先 flush、为什么 dedupe）。两处瑕疵：`flushPendingData()` 的注释在讲"测试怎么用"（S2）；`#setState` 早退路径的隐含前提没写（S6）。 |
| 范围外改动 | ✅ 没有。新增常量 `DATA_NOTIFY_INTERVAL_MS`（`client-src/lib/model-constants.js:59`）是这次改动必需的，不是顺手改模型常量；没有其它 UI 改动。 |
| 与既有约定冲突 | ⚠️ 在生产类上加了测试专用公开方法（S2）。 |

### 3.8 还原与基准哈希（发布用）

所有临时改动（pre-fix 版 `serial-session.js`、`MAX_PENDING_DATA_*`、flush 前置删除、33/100 常量、`client.js` 重建、探针脚本）均已还原并核对：

| 文件 | sha256（工作区） | `git hash-object` | `HEAD` blob | 一致 |
|---|---|---|---|---|
| `host/serial-session.js` | `2234d4879ccc76f91ac11e0ef1cf53ee8e95f3bf2c2b91c1e31d30c03edc79b1` | `df0250b3649319452a89cc8639f015ce416026e9` | 同左 | ✅ |
| `client-src/model/serial-log-model.js` | `98f7704938aa3abced422706dc937932e389ed738fd5d26c9b91f9a09e3c2f95` | `7ac8d539be297c8a9b74fa1d3ec75e76acad11db` | 同左 | ✅ |
| `client-src/lib/model-constants.js` | `cf0d0d92a8b86137e6b67517f6366a1ffcf12a77b2529dafe06c3728c0c31551` | `024fe7b464daa02c26cb6386c43b1bd330052faf` | 同左 | ✅ |
| `client.js` | `1cdf965d2bf92a4d0f76f6fb22cacd097a3fc303518a881ccc07851de71548eb` | `0d5da2a162b732c8433f3dabc23fc6f8d48bb9d5` | 同左 | ✅ |

`git status --short` 只剩证据目录 `.review-evidence/`（已拷到 `deliverables/evidence/U-main-serial-flood/`）。**未 commit、未 push、未改 `main`。**

---

## 4. 关键数字：他们的修复之后，单帧渲染成本是多少？

用我方分支上的 `scripts/bench-log-render.mjs`（从 `yanen-bohoon/log-render-budget` **只拷这一个文件**到评审工作区跑，**没有合并、没有改动 main**），负载「900 行/秒 × 1000 字符 × 5 秒」，驱动的是 `main` 上的 `client.js`：

| 指标 | 他们修复之后的 main | 我方 `log-render-budget` 分支 | 倍数 |
|---|---|---|---|
| 单帧重绘 `avg` | **69.2 ms / 80.0 ms**（两次运行） | **1.34 ms / 1.67 ms** | **≈ 41–60×** |
| `p95` | 130.0 / 134.5 ms | 2.36 / 2.39 ms | ≈ 55× |
| `worst` | 149.0 / 138.8 ms | 3.10 / 6.76 ms | ≈ 20–48× |
| 一次画多少行 | **2000 行** | **201 行** | — |
| 重绘次数/秒 | 8.2 / 8.5（被 100 ms 节流压住） | 7.9 / 8.0 | — |
| 主线程占用（重绘） | **58.9% / 69.8%** | **3.30% / 4.19%** | ≈ 16–18× |
| 最坏单帧（model+render） | **214.7 / 244.3 ms** | 13.1 / 15.4 ms | ≈ 14–18× |
| 模型侧耗时 `avg` / `worst` | 1.44–1.53 / 6.9–13.4 ms | 1.05–1.33 / 2.6–2.9 ms | — |

**回答第 3 点的问题：他们的改动之后，单帧渲染成本仍然是 70–80 ms 级（p95 ≈ 130 ms，最坏 149 ms）。他们只是把"多久发生一次"从每帧一次降到 100 ms 一次，没有降低"一次多贵"。所以：只降频，不降成本——我方 `log-render-budget` 那张卡仍然必要，而且它是唯一能把单帧成本从 80 ms 降到 1.7 ms 的改动。**

（旁证：同一份 bench，他们修复前后的 Host 侧数字只差帧率和线缆字节，`renderMs` 一类指标完全不受影响；我也单独把 `DATA_NOTIFY_INTERVAL_MS=0` 跑过一遍——重绘次数变 21.5/秒、主线程占用升到 62–65%，但单帧重绘仍是 30–134 ms，说明"降频"和"降成本"是两件独立的事。）

---

## 5. 未覆盖项

1. **没有真机**：未接真实 USB CDC 设备，未开/未关 DSH 桌面端（任务边界）。所有"洪水"都是 `FloodTransport` / 假 socket 合成。
2. **`renderMs` 是下限**：bench 走的是真实 `client.js` + 假 DOM 的树构建，不含浏览器 layout/paint；真机 1000 字符长行、2000 行的重绘只会更贵，不会更便宜。
3. **多会话 / 与 SSH 终端争用主线程**：只测了单串口；没有测"3 个串口同时洪水 + SSH 终端正在刷 xterm"的组合，而这三者在真机上共享同一个渲染线程。
4. **WS 背压丢帧未真复现**：`host/stream.js:131-133` 的 8 MB 静默丢帧只做了代码审读，没有用慢消费者把 `bufferedAmount` 顶到阈值去实测丢多少行。
5. **真实浏览器下的点击延迟未测**：我用的是 `setTimeout(0)` 探针近似"点击排队"，没在真实 Chromium/DSH 里点过按钮；真机的点击→绘制延迟会再多一点。
6. **长时间 soak 未做**：最长只跑到 6 秒洪水，没有验证 10 分钟以上会不会有内存增长（`#pendingData` 有上界，但没实测 RSS）。
7. **`cb2e371` 的"卸载后重绘"**：只靠代码审读 + 变异（存活）判断，没有在真实 DSH 卸载流程里验证 timer 是否曾经触发过。

---

## 附：证据文件

`deliverables/evidence/U-main-serial-flood/`

| 文件 | 内容 |
|---|---|
| `tests-baseline-main-head.txt` | main 工作区 `npm test` 全文（752/752，40.4 s） |
| `tests-baseline-review-worktree.txt` | 评审工作区 `npm test` 全文（补齐被忽略 docs 后 752/752） |
| `frame-rate-pre-0.65mbs.json` | 修复前（`4dad5c8` 版 serial-session）帧率/close 数字 |
| `frame-rate-post-0.65mbs.json` / `frame-rate-post-target-2.7mbs.json` | 修复后同输入 / 目标 2.7 MB/s 档 |
| `render-bench-main-900x1000.json` | **第 4 点主数字**（他们修复之后的单帧成本） |
| `render-bench-ours-900x1000.json` | 对照组：我方 `log-render-budget` 分支同输入 |
| `click-latency-throttle-on.json` / `click-latency-throttle-off.json` | 100 ms 节流开/关的点击延迟实测 |
| `order-guard-probe-shipped.json` | 顺序守卫探针（出厂代码） |
| `_review-order-guards.mjs` / `_review-click-latency.mjs` | 我写的两个探针脚本（只读、不产仓库文件） |
| `bench-log-render.mjs` | 我方分支 bench 脚本副本（仅此一个文件，未合并分支） |
| `bench-serial-frame-rate.shipped.mjs` | 他们自带的 bench 原文（便于对照） |
| `base-hashes.txt` | 还原后的 sha256 / git blob 基准哈希 |
