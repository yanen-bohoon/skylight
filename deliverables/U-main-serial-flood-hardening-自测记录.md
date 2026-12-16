# U-main-serial-flood-hardening 自测记录

**经办**：寇豆码（全栈开发）
**基线**：`main` @ `5245894`（`c6acdcd` + `cb2e371` 已在树上）
**评审依据**：`deliverables/U-main-serial-flood-评审报告.md`（评审员苟德拜；该文件在**主工作区** `C:\Users\Administrator\Documents\projects\dsh-io-workbench\deliverables\` 下，本 worktree 的 `deliverables/` 是空目录，`docs/*.md` 与 `deliverables/*` 都被 `.gitignore` 挡在版本库外）
**工作区**：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/main-flood-hardening`（分支 `yanen-bohoon/main-flood-hardening`）
**边界执行**：未改任何已实现行为（33 ms / 100 ms / 2000 行 / 256 KB 全部原值），未动 `host/serial-transport.js` 与 `client-src/ui/log-view.js`，未动 RPC/WS 帧格式与既有字段，未接真实设备、未关/重启桌面端。`host/serial-session.js`、`client-src/model/serial-log-model.js`、`client-src/lib/model-constants.js`、`client.js` 四个文件的 blob 与 `HEAD` **逐一相同**（见 §6）。

---

## 1. 一句话结论

评审 3 条阻断全部闭环：顺序 2 条、节流 3 条共 **5 条新用例**，每条都用定点变异自证「去掉那行 → 该条必红」（9 个变异 9 红，见 §4）；提交信息里「断开 0.7 ms」被订正成两条路径分开的口径，写进 `docs/SERIAL-FLOOD-DISCONNECT-METRICS.md`；`host/stream.js` 的 8 MB 背压静默丢帧按「量化 + 两个选项成本」记录，**未实现**（§7）。

---

## 2. 新增用例（5 条，全部新增）

| # | 用例 | 文件 | 守的是什么（去掉即复发） | 锚定的实现行 |
| --- | --- | --- | --- | --- |
| 1 | `SerialSession: a late subscriber sees queued lines once, from its snapshot only` | `test/serial-session.test.mjs` | 订阅者先拿 snapshot 再拿增量；排队中的行 **只能**出现在快照里一次，不得被 tick 重放成 `data` 帧（评审探针：删掉这行会让新订阅者看到 2 份同一行） | `host/serial-session.js:462`（`subscribe` 的前置 `#flushDataFrame()`） |
| 2 | `SerialSession: TX, stats and state frames never overtake queued receive lines` | `test/serial-session.test.mjs` | 三处「先 flush 再发帧」：TX 写入时 RX 还在队列里 → TX 不得抢在前面；stats 帧不得早于它统计的行；state 帧（错误同步落地）不得把最后几行吞在后面 | `:1364`（TX/flash）、`:1459`（`#emitStats`）、`:1490`（`#setState`） |
| 3 | `SerialSession: the 33 ms tick sends the coalesced frame without a test flush` | `test/serial-session.test.mjs` | 真正走 33 ms 定时器：不调 `flushPendingData()`，断言 5 s 内统计帧不会替它兜底（`statsIntervalMs: 5000`），且帧必须等够 ≥25 ms 才落地 | `:1394-1397`（`setTimeout(..., DEFAULT_DATA_FLUSH_INTERVAL_MS)`）、`:20` |
| 4 | `SerialLogModel: a burst repaints once when the 100 ms window ends, and not before` | `test/serial-log-model-unit.test.mjs` | 面板节流的**延迟那一半**：窗口内只重绘 1 次、快照仍即时更新、窗口到点补 1 次 notify、之后再无第二次（不是 repeating ticker） | `client-src/model/serial-log-model.js:4238-4243`（`#notifyTimer` 回调里的 `#lastNotifyAt`+`#notify()`）、`model-constants.js:59` |
| 5 | `SerialLogModel: dispose clears the pending repaint timer instead of letting it fire` | `test/serial-log-model-unit.test.mjs` | `dispose()` 把已武装的重绘定时器释放掉：用 `clearTimeout` 观测确认那个 handle 真的被清，且卸载后 150 ms 内不再有 notify | `:3989`（`dispose` 里的 `#clearNotifyTimer()`） |

**为什么第 4/5 条放在模型单测、不放面板测**：整套 `client.test.mjs` 启动时会异步补几次列表/历史刷新，每次都是**非节流** publish（实测在 burst 后约 3–6 ms 落地，`#handleFrame`/`onChange`/`refreshSessions` 三处栈），它会 `#clearNotifyTimer()` 并立即 notify，于是「100 ms 窗口」在面板层面不可观测。模型单测的 `createModel()` 没有 `listSessions`/`terminalArchive`，没有这些跟屁虫 publish，窗口是确定的。面板层面则由既有用例 `a burst of data frames repaints once per interval…` 守「立即那一半」，且 `test/client-src-drift.test.mjs` 保证 `client.js` 与 `client-src` 逐区一致，所以模型单测的结论对产物同样成立。

---

## 3. 每条新用例的「为什么能变红」

设计要点（都是评审 B1/B2 指出的绕过点）：

- 顺序用例**不调** `flushPendingData()` 去「替实现证明」；只在「已经 flush 过、断言不该再有帧」的地方用它（用例 1 用它确认没有重放）。
- 节流用例**不调** `flushPendingData()`，靠真实定时器/时钟推进；用例 3 还专门把 stats 间隔拉远，防止统计帧悄悄把队列冲掉（这正是评审 A2 存活的原因）。
- 用例 1 先造出「早期订阅者看到 0 个 data 帧」的排队态，再让新订阅者进来，从而证明 flush 发生在「新订阅者挂上之前」。
- 用例 2 的三段各用**同步返回**的触发器（`write()` 的 await 只让微任务、`emitError()` 完全同步），不依赖 33 ms 定时器先到，变异后必然顺序颠倒而不是「晚点才到」。

---

## 4. 变异表（9 个变异，实跑，9 红）

方法：`node deliverables/mutation-runner.mjs <ID>` → 只跑该用例所在文件 → `node deliverables/mutation-runner.mjs restore` → 核对 blob。
（`mutation-runner.mjs` 会先备份成 `*.mutbak`、要求「被删/被改的字符串恰好出现 1 次」，还原按字节拷回。）

| ID | 定点改动（精确删/改哪一行） | 跑哪些用例 | 结果 |
| --- | --- | --- | --- |
| D | 删 `host/serial-session.js:462`（`subscribe` 前置 flush 三行注释 + `this.#flushDataFrame();`） | `serial-session.test.mjs` | 🔴 红 1：用例 1 |
| G | 删 `:1364`（TX/flash 前置 flush 的注释 + 调用） | 同上 | 🔴 红 1：用例 2（TX 段） |
| F | 删 `:1459`（`#emitStats` 前置 flush 的注释 + 调用） | 同上 | 🔴 红 1：用例 2（stats 段） |
| E | 删 `:1490`（`#setState` 前置 flush 的注释 + 调用） | 同上 | 🔴 红 2：用例 2（state 段）+ **既有** `close flushes a final partial line…` |
| A | `DEFAULT_DATA_FLUSH_INTERVAL_MS` 33 → **0** | 同上 | 🔴 红 1：用例 3（帧 0 ms 就落地，wait 不到 25 ms） |
| A2 | `DEFAULT_DATA_FLUSH_INTERVAL_MS` 33 → **100000** | 同上 | 🔴 红 1：用例 3（`waitFor` 250 ms 超时） |
| M | 删延迟 notify 回调里的 `this.#notify();`（`serial-log-model.js:4242`） | `serial-log-model-unit.test.mjs` | 🔴 红 1：用例 4（窗口到点没有补重绘） |
| I2 | `DATA_NOTIFY_INTERVAL_MS` 100 → **100000** | 同上 | 🔴 红 1：用例 4（窗口到点没发生） |
| J | 删 `dispose` 里的 `this.#clearNotifyTimer();`（`:3989`） | 同上 | 🔴 红 1：用例 5（`clearTimeout` 没被调用，定时器仍在册） |

> 评审里存活过的 8 个里，本卡清单覆盖的 7 个（A/A2/D/F/G/M/J）现在全部被抓；H（`#flushDataFrame` 里的 `clearTimeout`）不在本卡清单，仍记录在 §10-5。E 原本就有既有用例兜底，现在多一条。
> 还原后四个源文件 blob 与 `HEAD` 一致：`serial-session.js` `df0250b`、`serial-log-model.js` `27d06c6`、`model-constants.js` `024fe7b`、`client.js` `ddb38fb`（见 §6）。
> 注：变异 M/I2/J 只改 `client-src`（新用例直接 import 源码），**没有重建 `client.js`**；重建一致性由 §6 与 `client-src-drift.test.mjs` 保证。

---

## 5. 全量测试与基线

| 运行 | 条件 | 结果 |
| --- | --- | --- |
| 基线（改动前） | 全新 worktree，**缺**被 `.gitignore` 忽略的 `docs/*.md` | **771 条（= 改动后 776 − 新增 5）/ 3 失败**（失败名见下） |
| 本卡改动后 | 同上 + 补回主工作区的 29 个本地 `docs/*.md` | **776/776 通过，0 失败，≈40 s** |

3 条基线失败项（与代码无关，全新 worktree 必有，属环境）：

1. `architecture: the documented L0 list matches the real core` — `docs/ARCHITECTURE.md` 不存在
2. `locale metadata is complete in English and Chinese and points at the detail document` — `docs/DETAIL.md` 不存在
3. `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` — 同上

处理：把主工作区里 29 个**被 `.gitignore` 忽略**的 `docs/*.md` 按字节拷进本 worktree（不产生任何 `git status` 变化），再跑：**776/776，0 失败**。`771 + 5 = 776`，且上面 3 条随文档就位而通过 —— 本卡**没有新增任何失败项**，失败项数量与名称和基线一致（基线 3 条全部是「文档不在 worktree 里」的环境问题，不是代码问题）。全量输出：`deliverables/evidence/tests-full-776.txt`。

---

## 6. 产物与源码一致性

```text
node scripts/build-client.mjs   → client.js generated regions already up to date
git hash-object client.js       → ddb38fba0cb0097a6d9d19fd48f18b7304e5d12b
git rev-parse HEAD:client.js    → ddb38fba0cb0097a6d9d19fd48f18b7304e5d12b   （相同）
git hash-object host/serial-session.js client-src/model/serial-log-model.js client-src/lib/model-constants.js
                              → df0250b… / 27d06c6… / 024fe7b…  = HEAD 同名 blob
```

本卡**没有**行为改动，产物无变化。新增的 `scripts/bench-serial-click-latency.mjs` 是测量脚本，不进 bundle（只 import `test/client-harness.mjs`，与既有 `scripts/bench-log-render.mjs` 同构）。
唯一可能影响产物的是「测试辅助代码」——没有：新增用例直接 import 源码/跑真实 `client.js`，未改任何被生成的区域。

---

## 7. `host/stream.js` 背压静默丢帧：量化 + 两个选项（**本卡不实现**）

### 7.1 机制（`host/stream.js:6,131-135`）

`ws.bufferedAmount > 8 MiB` 时，`frame.type !== 'snapshot'` 的帧全部**静默跳过**（`data` / `dropped` / `stats` / **`state`**）。合帧之后：

- 一帧 `data` 最多 **2000 行 / 256 KiB**（`host/serial-session.js:21-22`），所以「一次静默丢 1 行」变成「**一次静默丢最多 2000 行**」；
- `dropped` 帧本身也在被丢的行列，客户端的 `droppedLines` 就此**停更**；
- 只有 `snapshot` 有豁免，而客户端**只在订阅时**拿一次快照（无快照 RPC、`data` 分支只做 append），所以积压期结束也不会自愈 —— 面板停在旧内容上，直到换会话/重连/重载面板。

### 7.2 量化：什么速率/多慢的客户端会踩到

设生产速率 P（合帧后的线上字节率）、消费速率 C，积压以 (P − C) 增长，阈值 8 MiB = 8,388,608 B：

| 场景 | 触顶时间 |
| --- | --- |
| P = 0.65 MB/s（评审同档），消费者完全停摆（C = 0） | **≈ 12.9 s** |
| P = 2.7 MB/s（提交说明的上限档），C = 0 | **≈ 3.1 s** |
| P = 0.65 MB/s，C = 0.4 MB/s（慢机器/远程面板） | **≈ 33 s** |
| P = 0.44 MB/s（本机实测线上率），C = 0 | ≈ 19 s |

消费侧必须「**连续**好几秒不处理 socket」才会踩到，所以触发条件是**主线程被长时间占住**（长任务/GC/挂起的标签页/远程慢链路），不是「帧多」。`5245894` 之后单次重绘已降到 ~1.4 ms、9 次/秒（§8 实测），本地消费者按 0.65 MB/s 都吃不掉，因此**目前是低概率、零可见性**：一旦发生，用户看到的是「日志不再更新」，没有任何提示，且丢的量级可能是数千行。

设计上的取舍也值得记：8 MiB 是**有意的内存上限**（避免慢渲染器让 Host 无限缓存），丢 `data` 帧本身是合理降级；问题只在于「丢了不说」+ 合帧把单帧粒度放大了 2000 倍。

### 7.3 选项 ①：如实告知（「已丢弃 N 行」）

需要动的地方与成本：

| 层 | 改动 | 量 |
| --- | --- | --- |
| Host `stream.js` | 跳过帧时按 `frame.lines?.length ?? 1` 记账（per 连接），把累计值挂到**下一次可发的** `stats` 帧上，同时挂到**下一次 `snapshot`**（快照有豁免，能穿过阈值） | +30–50 行 |
| Host `serial-session.js` / `service` | 把 stream 层计数透出（或改由 session 层在 `#emit` 时记账），保证「不再在阈值下继续叠加」 | +15–25 行 |
| Client model | `stats`/`snapshot` 分支读新字段（**新增字段，不改既有字段**），存 `record.silentDroppedLines`；与 ring buffer 的 `droppedLines` 分开显示 | +20–30 行 |
| 面板/i18n | 头部或状态条「已丢弃 N 行（跟不上面板）」中英各一条；`droppedLines` 与它不能合并成一个数字 | +2 处文案 |
| 测试 | 假 ws 把 `bufferedAmount` 顶过阈值 → 断言跳过被记账；`stats`/`snapshot` 带上计数且单调；客户端采纳；i18n key 齐套 | 4–6 条 |

- 成本：**0.5–1 人日**（不含 UI 走查）。
- 契约面：帧类型不变，只**新增**字段（老客户端忽略未知字段），但仍属「对外可见的字段新增」，需要 owner 点头，且要和「`droppedLines` 是 ring buffer 丢弃」区分清楚，否则新的误读比旧的更糟。
- 遗留难点：计数语义（per 连接 vs per 会话、重连后是否清零、快照里带「从某时刻起的累计」）必须先定，否则就是另一个「0.7 ms」。

### 7.4 选项 ②：保持现状，但写明

- 只写文档（本文件 §7 + `docs/SERIAL-FLOOD-DISCONNECT-METRICS.md` 的风险登记 + 在面板限制说明里加一句「面板长时间卡住时日志可能静默缺口，重新打开会话可恢复」）。
- 成本：**≈ 0.5 人日**；0 行代码、0 条测试、0 契约改动。
- 残余风险：用户无感知；`stats` 冻结本身就是唯一线索（而它也被丢）；只能靠「重开会话」恢复。
- 可承受的理由：合帧已把帧数降了约 150 倍；面板单帧成本已降到 ~1.4 ms；本地实跑 0.44 MB/s 线上率、消费者只要不连续停摆 ~19 s 就碰不到；现场至今没有一例 >8 MiB 积压的证据（评审也未复现，见 §10-6）。

### 7.5 建议

**本卡按选项 ② 处理（只记录，不改）**，把 ① 留成独立卡：
理由是同一条「不要让结论自说自话」的教训 —— ① 的价值全在计数语义与文案，做错的成本比不做高；而 ② 已经把风险、量级、恢复路径和触发条件写死，评审/owner 可以在任何时候用这份数字决定要不要上 ①。
若以后要上 ①，建议顺序：先定计数语义（per 连接、快照里带累计+复位点）→ Host 记账并挂 `stats`/`snapshot` → 再动面板文案。

---

## 8. 订正后的口径（摘要）

完整版见 `docs/SERIAL-FLOOD-DISCONNECT-METRICS.md`（含逐条复现命令）。核心三句：

1. 提交说明里的「0.7 ms」= **Host 侧 `service.close()`（先退订后关闭）**，本机 6 次实测修复前 **0.59–0.74 ms**、修复后 **0.54–0.98 ms**（两批区间重叠，修复后那批反而略高一点，是噪声）；评审在 0.65 MB/s 下测得 0.90 → 0.73 ms。前后同量级，**不能**当作「点击延迟已解决」。
2. 用户点「断开」= **点击排队 + 点击回调里的同步重建与重绘**。`cb2e371`（渲染预算合入前）：排队 p95 46 ms（最坏 105 ms）+ 同步 60–88 ms；`5245894`（渲染预算合入后）：排队 p95 **17.2–18.6 ms** + 同步 **1.9–3.1 ms**（本机 3 次/组，900 行/秒 × 1000 字符）。这一档里开/关节流的同步段已经分不出高下，正好说明「重绘成本」才是那条路径的主变量。
3. 这次修复真正改变的是**帧率与主线程占用**：同输入 **≈3.4 千帧/秒 → 23 帧/秒**；100 ms 节流把重绘 23 → 9 次/秒、主线程 2.9% → 1.3%（合入渲染预算前的对照是 21.7 → 11 次/秒、65% → 33%）。

复现（本次实际跑过的命令与结果都在 `deliverables/evidence/`，见 §9）：

```text
node scripts/bench-serial-frame-rate.mjs 6 0.65          # 帧率 + Host closeMs
node scripts/bench-serial-click-latency.mjs 4 900 1000   # 点击排队 + closeSession 同步段
```

> ⚠️ `docs/*` 被 `.gitignore` 忽略（只放开两张 png），所以 `docs/SERIAL-FLOOD-DISCONNECT-METRICS.md` 那份详细版**只留在本机磁盘**、不进版本库。
> 已按追加任务处理：**能随仓库走的订正写进 `README.md` 的「洪水期间『断开』花了多少时间：口径与复跑」一节**（见 §11），`docs/` 那份开头也标注了「本机笔记，不进版本库」。要不要把 `docs/` 放出来仍由 owner 决定（本卡未改 `.gitignore`）。

---

## 9. 证据文件

`deliverables/`（未跟踪，按交付惯例放本地）：

| 文件 | 内容 |
| --- | --- |
| `mutation-runner.mjs` | 9 个定点变异 + 按字节还原（本卡 §4 的实跑工具） |
| `evidence/frame-rate-pre-4dad5c8.json` | 修复前 `bench-serial-frame-rate` 原文（3 次，closeMs 0.59/0.74/0.60，3,416–3,433 帧/秒） |
| `evidence/frame-rate-post-cb2e371.json` | 修复后同脚本原文（3 次，closeMs 0.98/0.57/0.89，23 帧/秒） |
| `evidence/click-latency-throttle-on-5245894.json` | 现状 100 ms 节流（3 次：8.98–8.99 重绘/秒、排队 p95 17.2–18.3 ms、同步 2.57–2.80 ms） |
| `evidence/click-latency-throttle-off-5245894.json` | `DATA_NOTIFY_INTERVAL_MS=0`（3 次：22.97–23.21 重绘/秒、排队 p95 17.9–18.6 ms、同步 1.94–3.09 ms） |
| `evidence/tests-full-776.txt` | 全量 `npm test` 原文 |

---

## 10. 未覆盖项（诚实清单）

1. **没有真机/真浏览器**：全部洪水是合成的（`FloodTransport` / 假 socket），`renderMs` 只含树构建、不含 layout/paint，真机只会更贵（与评审 §5 一致）。
2. **用例 3 的「不到点不发」半边**用「落地等待 ≥ 25 ms」表达：如果测试机的**事件循环被外力阻塞 ≥25 ms**，变异 A（33→0）可能溜过去。同机实测落地 31–33 ms，正常跑没有余量问题；用例 3 仍保留「发出后同步断言 0 帧」的强断言。
3. **面板层（真实 `client.js`）的延迟重绘没有直接用例**：启动期有几次非节流刷新会合法地重绘，100 ms 窗口在面板层不可观测（见 §2 说明）；延迟路径在模型单测里守，产物一致性由 drift 用例守。这算**覆盖位置**上的取舍，不是漏测机制。
4. **`#setState` 同状态早退分支**（评审 S6）没有用例：早退不发任何帧，当前无行为可守；一旦早退分支将来要发帧，顺序会破——建议下次动这里时补。
5. **变异 H（`#flushDataFrame` 里的 `clearTimeout`）仍无守门**：不在本卡 5 条清单内（只影响「定时器空转」，不影响顺序/重绘语义），记录在此。
6. **背压丢帧未实测**：没有用慢消费者把 `bufferedAmount` 真顶过 8 MiB，全部数字是算术推导（§7.2）；也没有按本卡要求实现告知（§7.5 选 ②）。
7. **用例 5 是白盒观测**（`clearTimeout` 被调用），不是「真实浏览器卸载流程里 timer 曾经触发」的端到端证据；另：即使不清理，`#disposed` 守卫也让回调不发通知，所以这条守的是「释放」，不是「可见重绘」——与评审 S1 的描述一致。
8. **Host closeMs 的档位**：仓库自带 bench 的泵只能喂到 0.21 MB/s（评审 S8），所以绝对 closeMs（0.5–1.0 ms）与评审的 0.65 MB/s 档不完全可比，只能同机对照；结论（无差别）不受影响。
9. **未跑长时间 soak**：最长 6 s 洪水，没有验证 10 分钟以上的内存/RSS（`#pendingData` 有上限，但未实测）。

---

## 11. 追加：把订正写进被跟踪的 README（本轮补）

**问题**：`docs/*` 被 `.gitignore:26` 忽略，`docs/SERIAL-FLOOD-DISCONNECT-METRICS.md` 不进版本库 —— 提交信息改不了、文档又进不去，那句 0.7 ms 还会被后人引用。

**处理**（只动被跟踪的 `README.md`，未碰 `.gitignore`、未碰任何行为代码）：

1. `README.md` 在「## 开发」之后、「## 兼容性与已知限制」之前新增一节
   「### 洪水期间「断开」花了多少时间：口径与复跑」，原文见下。
2. `docs/SERIAL-FLOOD-DISCONNECT-METRICS.md` 开头加注「**本机笔记，不进版本库**」，并指向 README 那一节为准。
3. 本记录复制一份到项目目录 `C:/Users/Administrator/Documents/projects/dsh-io-workbench/deliverables/U-main-serial-flood-hardening-自测记录.md`（`Copy-Item` 按字节复制，复制后两侧 SHA-256 相同；工作区里那份留着）。

README 新增段落原文：

> ### 洪水期间「断开」花了多少时间：口径与复跑
>
> 先说最容易误读的一句：**合帧（33 ms 一帧）修的是帧率，不是点击延迟**。同一输入下 WebSocket 帧数从 **3,416–3,433 帧/秒降到 23 帧/秒**（`scripts/bench-serial-frame-rate.mjs`）；而用户在面板里点「断开」的等待，是渲染预算那张卡（`5245894`）降下来的——单次重绘从 ~80 ms 降到 ~1.4 ms。
>
> - **Host 侧 `service.close()`**：量的是「关闭动作本身」多久（脚本先退订再关闭，客户端不参与）。修复前 **0.59–0.74 ms**、修复后 **0.54–0.98 ms**，两批区间重叠、**没有可分辨差别**；它说不了任何关于「点一下要等多久」的事。
> - **用户点「断开」**：代价是「点击排队（等一次在飞的重绘）+ 点击回调里同步重建快照并立即重绘」。渲染预算合入前是**排队 p95 46 ms（最坏 105 ms）+ 同步 60–88 ms**；`5245894` 之后是**排队 p95 17.2–18.6 ms + 同步 1.9–3.1 ms**。
>
> 复跑上面两行（不需要真机：假 socket + 真实 `client.js` + 真实面板树）：
>
> ```powershell
> node scripts/bench-serial-frame-rate.mjs 6 0.65          # 帧率 + Host 侧 closeMs
> node scripts/bench-serial-click-latency.mjs 4 900 1000   # 点击排队 + closeSession 同步段
> ```
>
> 逐次实测、复现步骤与限制（不含浏览器 layout/paint、未接真机）写在**本机笔记** `docs/SERIAL-FLOOD-DISCONNECT-METRICS.md` 里。注意 `docs/*` 被 `.gitignore` 忽略，那份笔记**不进版本库**，只留在写它的机器上——能随仓库走、供后人查阅的是本节。

**补完后的校验**（本 worktree，`docs/*.md` 已按 §5 从项目目录按字节补回，不是造文档）：

```text
node scripts/build-client.mjs → client.js generated regions already up to date
git hash-object client.js      → ddb38fba0cb0097a6d9d19fd48f18b7304e5d12b（= HEAD:client.js，无 diff）
npm test                       → tests 776 / pass 776 / fail 0 / 39.99 s
```

> 说明：全新 worktree（没有那 29 个被忽略的本地 `docs/*.md`）仍会红那 3 条基线用例，名字见 §5；本次没有为了凑绿去新建/改写任何 `docs/` 文档，只是把项目目录里同一份本地文档按字节拷回。

