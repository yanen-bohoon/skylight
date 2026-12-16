# 背压丢帧可见化（Host 记账 + 客户端自算缺口）· 评审报告

- 评审人：苟德拜（只审不改）
- 评审日期：2026-12-11
- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/backpressure-notice`
- 基线：`029cffa7d18f14970365e18ebfb025d0bd733861`（main）
- 评审对象：11 个已改文件（`git diff --stat` = 318 insertions / 5 deletions）+ 3 个新文件（共 633 行），改动均未提交
- 环境：Windows x64，Node `v24.15.0`，`npm test` = `node --test --test-isolation=none "test/*.test.mjs"`
- 边界遵守：未改产品代码；临时变异/场景脚本已删除；所有被改文件已按 sha256 + `git hash-object` 还原并复核（见文末「基准哈希」）；未对真实设备读写，未动桌面端

---

## 一、结论

**退回**：核心记账设计成立（按行、搭在既有帧上、客户端两帧相减），兼容性无破坏，正常速率无噪声，8 MiB 阈值不动的结论站得住；但「一定被发现」这个承诺只在「消费者最终又读到了至少一帧」时成立，**消费者/链路永久静默时界面不会出现任何提示**（阻断 1 条）。另有 6 条建议，均不阻断。

- 阻断：1 条（B1）
- 建议：6 条（S1–S6）
- 复核：9 条开发自证变异全部复现为红；我另补的 3 组中 2 组被杀红、1 组（`streamSeq` 相等）**存活**，对应一条缺测（S5）
- 实跑：停摆 13.886 s 触顶，丢 45 帧 / 10 890 行，恢复后 95 ms 内送达第一帧，客户端算出 10 890（与 Host 计数严格相等），日志区只有 1 条提示；150 行/秒与 900 行/秒下 0 提示，帧数、帧型、既有字段与改前逐字一致

---

## 二、问题清单

### 阻断

#### B1 「一定会被发现」不成立：没有「超时未收到帧」检测，永久静默时界面零提示

- 位置：`client-src/model/serial-log-model.js:1255`（`#trackStreamAccounting` 只在收到 `snapshot`/`data`/`stats` 时更新，没有任何「距上一帧多久」的观测量）；`client-src/ui/terminal-view.js:414`（提示条件只有 `streamGapLines > 0`）
- 证据（我构造的实测，见「四、复核记录」R6）：把 `bufferedAmount` 钉在 8 MiB+1，连投 120 个 `data` + 5 个 `stats` + 1 个 `state` 帧，Host 一帧都不送；客户端 `streamGapLines = 0`、提示 0 条、`state` 仍为 `connected`、日志区没有新行。
- 影响：链路半开/网络黑洞（浏览器正常渲染、只是收不到包）或消费者零读取时，Host 的 8 MiB 队列可以把闸门永久顶在丢帧状态，客户端永远等不到「带最新计数的那一帧」；而统计帧也被同一个闸门丢掉，界面上的 RX 速率会**停在停摆前的旧值**（例如还显示 0.7 MB/s），用户看到的是「速率正常、日志不动」，恰恰是本卡要消除的误导。README:228/229 与自测记录 §4 的措辞把条件写清了（「只要有任何一帧送达」「恢复后第一帧」），但结论句「一定被发现 / 不存在失败模式」在永久静默下不成立。
- 期望：补一条「超时未收到帧」的客户端检测（不需要 Host 改动、不新增帧）：`#trackStreamAccounting` 里记 `record.lastAccountingAt`，复用已有的 1 s ticker，在 `state === 'connected'` 且 `now - lastAccountingAt > 3 × stats 心跳` 时显示第二条常驻提示（例如「已 N 秒没有收到 Host 的流心跳」），动作复用 `reloadStream`；收到任一 `data`/`stats`/`snapshot` 即清除。或者，把 README/自测结论改成「只要还能收到帧就一定被发现」，并在提示文案里说明这一前提（我不建议只改文案：半开链路是真实场景）。
- 为什么算阻断而不是建议：`stats` 是每秒一次的心跳（`host/serial-session.js:1441-1481`，连接期间空闲也发），「3 s 内没有任何计入心跳」本身就是一个干净、无噪声的断流判据；缺了它，本卡在最需要提示的场景（完全静默）反而零提示，与验收语「一定会被发现」直接冲突。

### 建议

#### S1 「重新加载会话」在环形缓冲溢出时会清掉缺口，而丢掉的行在界面上仍然不可见

- 位置：`README.md:235`（「重连不会被报成断流；也不会漏报……若缓冲本身溢出，那是既有 droppedLines 的语义」）；`client-src/model/serial-log-model.js:1266`（快照清 `streamGapLines`）；`droppedLines` 只出现在复制/AI 摘要头 `client-src/model/serial-log-model.js:3715`，日志区没有可见入口
- 证据：环形缓冲容量 100 000 行 / 32 MiB（`host/log-ring-buffer.js:1-2`），先到的是行数上限：本轮实测产线速度约 5 200 行/秒，**约 19 s 的停摆就会开始挤掉早期行**（32 MiB 字节上限要到 ~46 s；速率更高时行数上限到得更早，2.7 MB/s 约 3 s）。此时点「重新加载会话」：快照只带最后 2000 行（`DEFAULT_PANEL_SNAPSHOT_MAX_LINES`），`streamGapLines` 被清 0，提示消失，界面没有任何「还有 N 行永久丢了」的可见信息（`snapshot.droppedLines` 只写进复制头）。本卡自测的 15.8 s 停摆已产出 82 500 行，离 100 000 行上限只差约 3 s，不是极端场景。
- 期望（择一）：① `reloadStream` 后若 `snapshot.droppedLines` 比之前增大，保留/换成一条「缓冲溢出，已永久丢 N 行」的提示；② 或把 `droppedLines` 变成日志区可见指标。至少在 README 写明「缓冲溢出后重载会把缺口提示清掉，永久丢失只在复制头与 AI 摘要里可见」。

#### S2 丢掉的 `state` 帧：2 s 轮询只兜底「状态」，不兜底 `message`/`code`

- 位置：`README.md:240`；`host/serial-service.js:169-245`（串口会话的 `session/list` 条目只带 `state`，不带 `error`/`message`）；`client-src/model/serial-log-model.js:940-984`（`#mergeRecordInfo` 只在 `info.error` 非空时更新 error）
- 证据（R7）：停摆中投递 `{type:'state', state:'error', message:'device unplugged', code:'serial/device-offline'}` 被丢；把 `session/list` 改成 `state:'disconnected'` 后手动 `refreshSessions()`：`state` 在轮询后确实纠正为 `disconnected`，但 `error` 仍为 `null`、`statusMessage` 仍为 `''`——原因与错误码丢失。
- 期望：给串口 `session/list` 条目补 `error`/`code`（SSH 条目已有 `error`），或在状态合并时对丢失的 `error` 状态保留一条通用文案。属既有语义的补齐，不阻断本卡。

#### S3 `reloadStream` 在新连接建立前就把缺口清零，开失败时提示凭空消失

- 位置：`client-src/model/serial-log-model.js:482-493`（先 `streamGapLines = 0`、`streamSeq = null`，再 `#closeSocket`/`#openSocket`；`#openSocket` 失败只置 `state='error'`，`reloadStream` 仍返回 `true`）
- 现象：Host 不可达/握手失败时，用户点「重新加载会话」，提示先消失、日志也没重载，等于把唯一证据清掉。
- 期望：`streamGapLines = 0` 交给新快照到达时的重新定基去做（`#trackStreamAccounting` 的快照分支已经会清），`streamSeq = null` 可保留以强制下一次帧重定基；`reloadStream` 返回 `#openSocket` 是否真的成功（或至少在 `#openSocket` 内区分）。

#### S4 「清空日志」不清缺口提示，需要在文档里表态

- 位置：`client-src/model/serial-log-model.js:3320-3336`（`clear` 只清 `lines`/选择/渲染锚点，不动 `streamGapLines`）；`client-src/ui/terminal-view.js:414`
- 证据（R8）：缺口 30 行时点清空，`lines` 1→0，提示仍为 1 条、仍写「已丢弃 30 行」。
- 判断：保留提示本身是合理的（丢的行确实不在日志里了），但目前没有任何文档说清「清空日志 ≠ 清空丢失记录」，容易让用户以为清空后一切归零。建议 README 补一句；若产品认为清空应复位，则改 `clear`。

#### S5 变异 N3 存活：`streamSeq` 相等/回退分支没有用例

- 位置：`client-src/model/serial-log-model.js:1260`（`rebase = … || seq <= record.streamSeq`）
- 证据：把 `<=` 改成 `<` 并让「相等 seq 的帧」按增量算缺口（见变异表 N3），12 条用例全绿。
- 说明：正常连接里 `seq` 严格递增，相等只可能来自重复帧或协议外情形，所以该分支在当前协议下不可达；但既然写了防御，就应有 1 条用例钉住「相等/回退 seq 不产生缺口、也不清缺口」的行为；或者删掉 `<=` 里不可达的部分。不影响功能，属测试质量。

#### S6 README 的「8 MiB ≈ 40 帧 ≈ 1.3 s」口径需要标注前提

- 位置：`README.md:239`
- 说明：40 帧 × 256 KB = 10 MiB（8 MiB 其实≈32 个满帧）；1.3 s 只有按 33 ms 合帧节奏、且帧都接近满上限时才成立。我这轮实测是 45 个 242 行的小帧、约 2.1 s 丢完（8 MiB≈2 s 的小帧量）。结论（不动阈值）不受影响，但数字容易被当成普适值。建议改成「32 个满帧；实测小帧约 2 s，0.65 MB/s 满速约 13 s 触顶」。

---

## 三、逐项核验（对应任务的 10 个必须核的点）

### 1. 「一定会被发现」的成立条件 → **不成立（阻断 B1）**

客户端只依赖「已送达帧」：算式 `本帧.streamLines − 上一帧.streamLines − 本帧.lines.length` 本身正确，也**不存在「提示帧自己被丢」**；但它的成立前提是「恢复后至少再来一帧」。消费者永久零读取、或链路半开（缓冲永远排不空）时，`data`/`stats` 全被同一个闸门丢掉，客户端一帧都收不到，于是：无提示、无新行、`state` 仍 `connected`、RX 速率冻结在旧值。结论：作为「丢帧可见化」的记账正确；作为「一定会被发现」的承诺不可接受，**必须补一条「超时未收到帧」提示**（或把承诺限定为「只要还能收到帧」并写进文案）。

### 2. 计数语义与重连 → **语义自洽，两种重连场景实测通过；缓冲溢出情形见 S1**

- 「本连接累计」确实归零：计数器在 `handleUpgrade` 回调内声明（`host/stream.js:162-171`），每次 WebSocket 升级都是新的闭包；用例 3 与我的新连接实测都得到 `streamSeq=1 / streamLines=0 / dropped=0`。
- ① 正常重连无缺口（R4）：`gap 0 → 0`、`notices 0`、socket 数 +1、新快照 `streamSeq=1`、日志被快照整段替换（30 行），**没有被报成断流**。
- ② 重连前后跨越一次触顶丢弃（R5）：停摆期丢 40 帧×50 行，客户端先算出缺口 **2000** 并显示 1 条提示；点重载后新快照带回 2000 行，`gap → 0`、提示消失、日志 2000 行。**没有漏判**（只要这些行还在 100 000 行 / 32 MiB 的环形缓冲里）；缓冲溢出情形见 S1——提示会被清掉，且 `droppedLines` 不可见。

### 3. 线上兼容 → **无破坏**（逐项给了证据）

- 仓库内对串口日志流帧做逐字 `deepEqual` 的只有 `test/stream.test.mjs:149`（本卡已改成「既有字段 + 4 个新字段」的 deepEqual）。`test/ssh-terminal-stream.test.mjs:147` 的 deepEqual 是 SSH 终端流（`host/ssh-terminal-stream.js`），本卡没碰。
- `host` 侧没有 `Object.keys(frame)` / 字段白名单校验；`test/*.mjs` 里仅 4 处 `Object.keys`，分别断言插件的导出、i18n 字典与 `index.js` 的 `apply/inject`，与帧无关。
- `snapshot` 的字段集没有被任何地方枚举校验：客户端 `normalizeSessionInfo` 只读 `frame.session`；`session.getSnapshot()` 返回的是 `#snapshotFrame()` 原对象（**不带** `stream*` 字段），所以 Agent 工具面（`host/agent-tool.js`、`host/session-tool.js`）与 RPC 面完全不变。
- CLI 面不受影响：`scripts/serial-cli.mjs` 的 `tail` 走 `host/serial-cli-bridge.js:489` 的 NDJSON `/stream`，它自己 `JSON.stringify` 自己的 payload，不经 `host/stream.js` 的 WS 帧；即使看到也会忽略未知字段。
- 新旧双向：旧客户端收到多 4 个键的 JSON 只按名字读已知字段（`#handleFrame`），不受影响；新客户端遇到旧 Host 时 4 个字段为 `undefined`，`#trackStreamAccounting` 直接 return（`serial-log-model.js:1256-1259`），不误报。`host/stream.js:195` 用 `{ ...frame, ...accountingOf() }` 复制后再发，进程内其它订阅者（agent-tool、cli-bridge）拿到的仍是原对象，**既有契约一个字段都没动**。
- 帧级等价性实测（R1）：同一批 65 个 `data` + 1 个 `stats` 输入，改前/改后都是 **67 次 send**、帧型序列相同、把 4 个新字段剥掉后**逐字相同**（150 行/秒与 900 行/秒两档都是）。

### 4. 提示质量 → **不刷屏成立；复位语义基本正确；重载的「完整」是有边界的**

- 不刷屏：同一时刻日志区最多 1 条（`data-dsl-stream-gap`），持续丢帧只更新 `data-dsl-stream-gap-lines` 与文案计数，不追加日志行。客户端用例 6 断言「提示 1 条 + 日志行数 = 实际收到行数」。
- 跨清空/切会话/切标签：提示挂在**每条会话记录**上（`session-view.js:105`、镜像 `serial-log-model.js:4152`），切会话/切标签按记录各自显示，不会串台；`clear` 保留提示（S4，需表态）。
- 「重新加载会话」：`reloadStream` 关旧 socket、开新 socket、由新快照整段替换日志（`serial-log-model.js:482-493`）——对**日志区自己的 2000 行窗口**通常是完整的（快照上限也是 2000 行，`DEFAULT_PANEL_SNAPSHOT_MAX_LINES`）；但它恢复的是「环形缓冲里仍保留的内容」，不是「历史上出现过的全部行」：缓冲溢出或长行按 4 MiB 字节上限截断时会少（S1）。

### 5. 正常速率不能有噪声 → **通过**

- 150 行/秒：65 个 `data` 入 → 67 次 send（1 快照 + 65 data + 1 stats），`streamGapLines=0`、提示 0 条（R2/R3）。bench 3 s 版：455 行 / 3 008 ms = **151 行/秒**，缓冲峰值 0.058 MiB。
- 900 行/秒：65 帧 × 30 行 = **1 950 行**，67 次 send，`streamSeq` 到 67，`streamGapLines=0`、提示 0 条（R2）。
- 帧率：`node scripts/bench-serial-frame-rate.mjs 3 0.65` → **23 帧/秒**（与 README 合帧后的 23 帧/秒一致），本卡没改合帧/节流预算。
- 与改前对比：帧数、帧型、既有字段逐字一致（R1），唯一差异是 4 个新字段。

### 6. `state` 帧被丢的兜底 → **覆盖状态转换，不覆盖 message/code**

- 2 s 轮询确实在跑：`client-src/model/serial-log-model.js:495-503`（`setInterval(..., 2000)`），`session/list` 的串口条目带 `state`（`host/serial-service.js:219-245`）。
- 实测（R7）：丢掉的 `state:'error'` + 端口断开后，轮询把 `state` 从 `connected` 纠正为 `disconnected`；但同时 `error=null`、`statusMessage=''`——**原因/错误码没有兜底**（串口 list 不带 `error`，见 S2）。
- 轮询间隔内的误判：最多 ~2 s 的滞后是文档已声明的取舍，可接受；要补的是 `error/code` 的并行来源（或丢弃后重放最新非计数帧），不是缩短轮询。

### 7. 阈值 → **理由站得住，不动是对的**

- 8 MiB = 8.39 MB：0.65 MB/s → 12.9 s、2.7 MB/s → 3.1 s、产 0.65 / 消 0.4 MB/s（净 0.25）→ ~33 s，三个数我都复算过，成立。
- 「一帧最多 2000 行 / 256 KB」属实（`host/serial-session.js:21-22`），8 MiB ≥ 32 个满帧；远大于面板 100 ms 节流与 200 行渲染预算造成的单次积压，**调小会把一次长重绘误判成停摆**；调大只多占 Host 内存。不改正确。
- 唯一要修的是「≈40 帧 ≈1.3 s」的口径（S6），不影响结论。

### 8. 测试质量 → **9 组复现全红；补的 3 组中 1 组存活**

- 开发自证 9 条（H1–H4、C1–C5）我按原表复跑，**全部变红**，且红在它指定的用例上（变异表见下）。
- 我补的 3 组：①去掉恢复后的缺口补记（N1）→ 用例 5/6/8 红；②只按帧不按行（N2）→ 用例 5/6/8 红；③`streamSeq` 相等也判成缺口（N3）→ **全绿（存活）**，因为正常速率的 `seq` 严格递增，只有人为造「相等 seq 的帧」才能触发（S5）。
- 4 个 Host 用例 + 5 个客户端用例都真正断言了行为（不是快照比对）：行数精确、stats 也带账、快照豁免并重定基、正常速率不多发帧、缺口累积、提示唯一、重连清提示、动作真的换 socket。

### 9. 全量 → **失败集合与基线完全相同**

| 项 | 基线 `029cffa` | 改动后 |
|---|---|---|
| 用例 | **776** | **785**（+9） |
| 通过 / 失败 | 773 / **3** | 782 / **3** |
| 失败项 | architecture 的 L0 清单；locale 指向 detail 文档；`docs/DETAIL.md` 不存在 | **同 3 条，逐字相同** |
| `node scripts/build-client.mjs` | — | `client.js generated regions already up to date`（源码与产物一致） |

基线是用 `git archive 029cffa` + 独立 `git init` 的干净副本跑的（工作区主索引在沙箱外、不可写，`git stash`/`worktree add` 都被拒；副本只用来跑测试）。首轮用无 `.git` 的导出副本跑时多出 1 条 `encoding` 假失败，建立独立仓库后消失，属导出方式造成的假象，已排除。

### 10. 四条铁律

- **改动最小**：Host 只动 `host/stream.js`（记账 + 4 字段）；客户端只动模型一处、视图一处、i18n/CSS/空模型/快照镜像各一处；`client.js` 是构建产物；阈值、合帧 33 ms、2000 行 / 256 KB、渲染预算、SSH 流均未动。
- **注释只讲为什么**：新增注释基本是「为什么计数搭在帧上」「为什么快照不计行数」「为什么按 Host 原样行数记账」；有一两处是「是什么」（如 `Per-connection stream accounting`），但都带原因，可接受。
- **契约只增不改**：4 个新字段只出现在 WS 帧上，既有字段语义未动（R1 剥字段后逐字相同；`data.lines` 在用例里显式断言原样保留）；`getSnapshot()`/RPC/CLI 面零变化；旧客户端/旧 Host 双向安全。
- **唯一的「改」是测试**：`test/stream.test.mjs:144-149` 把整串 JSON 相等改成含新字段的 deepEqual——这是加字段的必要适配，且新断言同时钉住了既有字段不变，可以接受。

---

## 四、复核记录（命令与数字）

R1 帧级等价性（改前 `host/stream.js` 取自基线副本，改后取工作区；同输入 65 帧）：

| 档位 | 改前 send | 改后 send | 帧型序列 | 剥掉新字段后既有字段 |
|---|---|---|---|---|
| 150 行/秒（7 行/帧） | 67 | 67 | 相同 | **逐字相同** |
| 900 行/秒（30 行/帧） | 67 | 67 | 相同 | **逐字相同** |

R2 正常速率客户端（真 `client.js`）：150/s → 455 行、67 send、`seq` 67、`streamLines` 455、gap 0、提示 0；900/s → 1 950 行、67 send、gap 0、提示 0。

R3 `node scripts/bench-stream-backpressure.mjs`（真 `host/stream.js` + 真 `client.js`，消费者模拟）：

| 项 | 本轮实测 | 开发自测 |
|---|---|---|
| 首次丢帧 | **13 886 ms**（0.70 MB/s） | 13 813 ms |
| 丢弃 | **45 帧 / 10 890 行** | 44 帧 / 10 648 行 |
| 恢复→第一帧 | **95 ms** | 48 ms |
| Host 恢复帧 | `streamSeq 343`、`streamLines 82 764`、`droppedFrames 45`、`droppedLines 10 890` | `342 / 82 522 / 44 / 10 648` |
| 客户端算式 | 82 764 − 71 632 − 242 = **10 890** | 10 648 |
| 提示 | **1 条**，`streamGapLines = 10890` | 1 条 / 10 648 |
| 正常速率段 | 65 data → 67 send、455 行、151 行/秒、0.058 MiB、0 提示 | 65 → 67、150 行/秒 |

两次运行的帧数/行数/时延有正常的运行时抖动，量级与结论一致；「Host `streamDroppedLines` == 客户端缺口」两次都**严格相等**。

R4 正常重连：`reloadStream` 返回 true，socket +1，`gap 0 → 0`，日志 30 行（来自新快照），新快照 `streamSeq=1`，提示 0。

R5 重连跨越触顶丢弃：停摆期丢 40 帧×50 行 → 客户端 gap **2000**、提示 1 条；重载后快照 2 000 行、`streamSeq=1`、`streamLines=0`、gap **0**、提示 0、日志 2 000 行。

R6 永久停摆：`bufferedAmount = 8 MiB+1` 后连投 120 帧×50 行 + 5 个 stats + 1 个 state → Host 送出 **0** 帧；客户端 gap 0、提示 0、`state='connected'`、日志 0 行。

R7 丢 `state` 帧 + 2 s 轮询：轮询前 `state=connected/error=null/statusMessage=''`；把 `session/list` 改为 `disconnected` 并 `refreshSessions()` 后 `state=disconnected`，但 `error=null`、`statusMessage=''`。

R8 清空日志：缺口 30、日志 1 行、提示 1 条 → 清空后日志 0 行、缺口仍 30、提示仍 1 条。

R9 变异表（每条只跑两个新用例文件，源码随后还原并校验 sha256）：

| # | 变异 | 结果 | 被哪条用例杀 |
|---|---|---|---|
| H1 | `streamDroppedLines += frameLineCount(frame)` → `+= 0` | 红 | 用例 1（另 2、3 也红） |
| H2 | 计数只挂 `data`，`stats` 不带 | 红 | 用例 2（另 1、4） |
| H3 | 快照不再豁免闸门 | 红 | 用例 3（另 1、2） |
| H4 | 每帧 send 两次 | 红 | 用例 4（另 1、2、3） |
| C1 | 删掉 data 帧的 `#trackStreamAccounting` 调用 | 红 | 用例 5（另 6、8） |
| C2 | `streamGapLines +=` → `=` | 红 | 用例 6 |
| C3 | 算缺口不减本帧行数 | 红 | 用例 7（另 5、6、8） |
| C4 | 快照不清缺口 | 红 | 用例 8 |
| C5 | `reloadStream` 不换 socket | 红 | 用例 9 |
| N1 | 去掉恢复后的缺口补记 | 红 | 用例 5/6/8 |
| N2 | 只按帧不按行（`seq − prevSeq − 1`） | 红 | 用例 5/6/8 |
| N3 | `seq <= prev` → `seq < prev`，相等 seq 也按增量算缺口 | **绿（存活）** | 无用例（缺测，S5） |

R10 全量：见 §三.9；基线 776/773/3，改动 785/782/3，失败项同名同条。

R11 帧率：`node scripts/bench-serial-frame-rate.mjs 3 0.65` → `framesPerSecond: 23`（`framesEmitted 68`、`maxEventLoopLagMs 11`）。

---

## 五、未覆盖项与剩余风险

1. **没有接真机、没在 DSH 桌面端里肉眼看渲染**：所有实测都是「真 Host 闸门 + 真 `client.js` 模型/面板树」，消费者用 `bufferedAmount` 模拟；浏览器内核发送缓冲、后台标签节流、真实半开链路的行为未测（B1 正是针对这类场景，属推断 + 可复现的机制推演）。
2. **没有专门用例覆盖丢 `state` 帧**（S2 是我用脚本手工复现的，不是回归用例）。建议补一条：状态帧被丢 + 轮询到达 → 断言 `state` 纠正。
3. **没有覆盖「重载时环形缓冲已溢出」**（S1）：需要把缓冲调小（或造 >100k 行）才能复现；本轮只做了机制推演与容量核算。
4. **没有覆盖 `ws.send` 同步抛错/连接关闭瞬间的在飞帧**：`host/stream.js:196` 的 catch 会吞掉，计数器已加，若客户端还能收到后续帧会被算成缺口（方向上不误报，但语义上是「没送达」）。现有 close 路径只会把状态置 `disconnected`、不会自动重连，实际影响小。
5. **`role="alert"` 的播报频率**：提示文案里的计数每帧都在变，屏幕阅读器会在每次更新时重新播报；视觉上不刷屏，听觉上可能刷屏。建议改成 `aria-live="polite"`/`role="status"`，或只在数量级变化（1→10→100→…）时更新文案。属可访问性建议，本轮未展开。
6. **阈值 8 MiB 的真实内存拐点**没测（本卡也没改）；本报告只确认「不该动」的理由成立。
7. 测试直接用 `client.js`（构建产物），所以客户端变异必须先 `node scripts/build-client.mjs`；我全部按此流程执行，并在每组变异后从备份还原 `client.js` 与源码，最终 sha256 全部一致。

---

## 六、基准哈希（临时改动已还原）

基线提交：`029cffa7d18f14970365e18ebfb025d0bd733861`
评审开始时 `git status --porcelain`：11 个 `M` + 3 个 `??`；评审结束时**完全相同**。临时脚本（`.review-mutate.ps1`、`.review-scenarios.mjs`、基线副本）已删除；变异期间对 `host/stream.js`、`client-src/model/serial-log-model.js`、`client.js` 的临时改动全部从备份还原并复核。`node scripts/build-client.mjs` 复核为 `generated regions already up to date`。

| 文件 | sha256（评审前后一致） | `git hash-object`（= diff 里的 blob） |
|---|---|---|
| `host/stream.js` | `C572046C7F13B8574FE8D7C6C4269827AEBA4FF32E58AB07A90AFB34110C37B1` | `247c7b8ffa85a33cc6c8fa313062b11f2e94aa5c` |
| `client.js` | `DD455636F2D59FA8FF6B316DAAEB8359EEDD25818B887E24597C237DAD203C2D` | `def39cf48f99ef2d8de54316c51dd396d36bfeb8` |
| `README.md` | `D9341AF079A910CACFCD57C64F1BC9948F948F220C99B2612F4209C4398475E1` | `d17f17b0aa9070c823adee91ada514ca27c48a1d` |
| `client-src/lib/i18n.js` | `40BDF116E2D9B7E87362C9A2147BF911E9D15A13F3476B2B5732A37BF6E4A7F9` | `630b1552028918603a1d53c5d981e21e3c29d2e7` |
| `client-src/lib/no-model.js` | `C44C190188E4F0962E53A0DC219E66F37895463CFD0BB09C6216D1B0F57CD27C` | `ef811320b62edd3dd2b337412247703fe6ec0207` |
| `client-src/lib/panel-css.js` | `4BB9FDADDE85F4D8C8EC74380778641FDC66799EE0275FC3C32888390818350C` | `be1bd84e87772a69e34199d3854431fceacb2d84` |
| `client-src/lib/snapshots.js` | `1B7D20C044CDDAF6AFA98B431D5D991F94D287690CB528E49523E778E7420B06` | `f547e75ebf795ccf2c84f15502e74d58b4dd9faf` |
| `client-src/model/serial-log-model.js` | `D988DB88C0D4B66AFE1572415F0462D67A504BB45E6C11B7DDF78B0A9E613C44` | `c55c94a90688aa7cdd7279c4102edda831bf7943` |
| `client-src/model/session-view.js` | `4022838458F22E0717A69413C3D43BFCBDAABFA32F35EDF4C28D085C95B8C4B5` | `3d94d59b8825d151110f8b538f9fe6911f640733` |
| `client-src/ui/terminal-view.js` | `4793F94791D175608E8339A5A2C69C865E6F908EBF75BF1C2D2728F494E204C1` | `b77cc18f029a6f5e1092013cef007bb3b3d26f35` |
| `test/stream.test.mjs` | `125DDC168D4E71FCF73388B6B040849631461E0DE1AF2E7B643B464DBC65F721` | `fee4a8dfc1f31f8cda908bb722fb4f711f1e06f8` |
| `test/stream-backpressure.test.mjs` | `B7445AFE533DBBCC2E3FD9239ADE427E7EB58F162F238F94B25BBB4CE526C686` | `803acda96506b536de24067c3a6cee38281669d0` |
| `test/stream-gap-client.test.mjs` | `942256D06D6E3A0E3592348A1EAA6D4014246842E9D42D603850123EF6724AD1` | `0f85505c4db332ee12760dbe983cb51142e379d5` |
| `scripts/bench-stream-backpressure.mjs` | `75C10AB8591CDDF1CBBE8C569634248499D85242DD534606EE8E069C20843005` | `f36064c29392e2c6a71f5c8ab53508a45a014571` |

---

## 定点确认（2026-12-11，评审人：苟德拜）

> 范围：只核调度方点名的五件（B1 闭环、三提示共存与复位、SSH 豁免、`state` 帧被丢的提示、回归与变异），不重开上一轮已通过的 Host 记账与兼容结论。上一节（§一–§六）是上一轮的结论与哈希；本轮改动后的当前哈希见本节 §7，两处不一致时以本节为准。

### 结论

**闭环。** B1 的静默判据实测成立（Host 零送出时 3.02–3.07 s 出现唯一一条「已中断」提示，恢复后 22–23 ms 首帧、缺口 3 300 与 Host `streamDroppedLines` **严格相等**，回落后提示消失）；三条提示可同屏（1/1/1、三个独立节点）且 disconnect / 重连 / 清空 / 切会话各自复位正确；SSH 豁免不误报；`state` 帧被丢的识别、解除与 2 s 轮询叠加都不打架；`npm test` 791/788/3，失败集合与基线 `029cffa` 776/773/3 逐条相同；20 组变异（开发表 18 + 我补 2）**全部被杀红**。

不闭环的只剩一个已点名的后续项 + 两处文案/可见性残余（均**不阻断**，见 §3、§4）：

- **后续项**：「SSH 卡死仍一声不响」属实。本卡范围内可接受——SSH 的 transcript 流没有周期心跳，而终端流的 500 ms stats 心跳在 PTY 卡死时照常送达（与空闲 shell 不可区分），帧级判据在 SSH 上原理性不可分；要覆盖得走输出/prompt 级判据，属另一张卡。
- **残余 R1**：状态帧被丢的提示文案写成「期间有**状态帧**被丢弃」，但判据只能证明「有非计数帧被丢」——实测丢一个 `dropped` 帧也会触发同一句，属文案 overclaim。
- **残余 R2**：该提示只渲染在丢行提示内部，`streamGapLines === 0` 时（如新连接只丢了 state 帧）`streamStateStale=true` 但界面看不到。

### 1. B1：真闭环（实跑）

| 项 | 本轮实测 | 开发自述 |
|---|---|---|
| Host 零送出期间 | `hostSentDuringSilence = 0`（闸门钉 8 MiB+1） | 0 帧 |
| 判出静默的时间 | **3 022 / 3 037 / 3 067 ms**（三次：脚本两次 + bench 一次） | 3.07 s |
| 静默时提示 | 中断 **1** 条、`data-dsl-stream-silent-seconds = 3`、gap 0、lost 0 | 1 条 |
| 静默时界面 | `state=connected`、RX 停在旧值 1200 B/s、`streamGapLines=0`（不编造丢行数） | 同 |
| 恢复首帧 | **22–23 ms**（脚本）/ **62 ms**（bench 3 067→3 129） | 61 ms |
| 恢复后缺口 | **3 300**，Host `streamDroppedLines = 3 300`（严格相等） | 3 300 |
| 恢复后提示 | 中断消失、丢行 1 条 | 同 |
| 去抖动 | 150 行/秒 + 每秒心跳连续 3.6 s，再空 **2 s（< 3 s）**：`streamSilentMs` 全程最大 **0**、中断提示采样 **0** 次 | 零误报 |

判据位置：`client-src/lib/model-constants.js:69`（`STREAM_SILENT_TIMEOUT_MS = 3000`）、`client-src/model/serial-log-model.js:539-547`（`#streamSilentMs`）、1 s ticker 在 `serial-log-model.js:521-535`、任何一帧刷新在 `serial-log-model.js:1094`。

### 2. 三条提示：共存与复位

- **共存**：构造 gap=2 000 + `droppedLines=500` + 停 3 s 无帧 → 日志区同时 **silent 1 / gap 1 / lost 1**，三个 `className` 互不相同（`dsl-presence-stream-silent` / `-gap` / `-lost`），文案分别为「已中断 N 秒」「已丢弃 N 行」「N 行不可恢复」。
- **复位实测**：

| 事件 | 中断 | 丢行 | 不可恢复 | 结论 |
|---|---|---|---|---|
| disconnect（`state` 帧） | 消失（`state≠connected`） | 保留 500 | 保留 300 | 合理：预期离线不报断流，事实性丢失不抹 |
| 重连/重载（新快照） | 0 | 0（快照重定基） | **保留 300** | 合理：不可恢复数不会因重载变小 |
| 清空日志 | 不受影响 | **复位 0** | **保留 300** | 符合要求：清空是用户对已发生丢失的了结，「真的丢了（不可恢复）」没被抹掉 |
| 切会话 | 按记录各自 | 按记录各自 | 按记录各自 | s1 gap 100 / 提示 1；s2 gap 0 / 提示 0；切回 s1 仍 1 |
| 清空后的下一帧 | — | 不吞缺口（基线保留） | — | 清空后新缺口仍能检出（再丢 50 行 → gap 50） |

`clear` 只清 `streamGapLines` 不清基线（`serial-log-model.js:3398`）；`reloadStream` 只清基线、缺口等新快照（`serial-log-model.js:482-495`）；不可恢复提示来自既有 `droppedLines`（`terminal-view.js:466`）。

### 3. SSH 豁免：安全，但 SSH 卡死确实无声 —— **可接受（本卡范围内），后续项**

- 判据：`#streamSilentMs` 对 `transport === 'ssh'` 直接返回 0（`serial-log-model.js:541-543`）。实测双会话同场景（3.4 s 无帧）：串口 `streamSilentMs=3 021` 且 1 条中断提示；SSH `streamSilentMs=0` 且 0 条提示。**豁免生效、不误报**；把豁免删掉的变异 N-B1c 被杀红，说明有用例钉住。
- 豁免为什么必要：SSH 的 `/serialLog/stream`（transcript）只发 `snapshot`/`data`/`dropped`/`state`，**没有周期 stats**（`host/ssh-terminal-session.js` 里没有 stats 定时器），去掉豁免会把空闲 SSH 误报成断流。
- SSH 卡死为什么仍无声：SSH 终端流 `/ssh/terminal/stream` 有 **500 ms** stats 心跳（`host/ssh-terminal-stream.js:8`），客户端 `ssh-terminal-model.js:283` 已在消费；PTY 卡死时心跳照来、输出没有，与「空闲 shell」在帧层面**不可区分**——不是判据没做，是这一路语义不可分。结论：**本卡可接受**；要覆盖需输出/prompt 级判据（后续卡），不能把 B1 的 3 s 判据直接搬过去。

### 4. `state` 帧被丢：机制正确、不打架；两处残余

- 识别：`lostFrames = seq − prevSeq − 1` 与 `streamDroppedFrames` 增量比较（`serial-log-model.js:1303-1311`）。实测停摆丢 1 个 `data` + 1 个 `state`（不占序号）→ `droppedFrames` 增量 2 > `lostFrames` 1 → `streamStateStale=true`，丢行提示内出现「期间有状态帧被丢弃，状态与错误原因可能不同步」；一帧完整 `state` 到达后 **true → false**、提示行消失。
- 与 2 s 轮询叠加：轮询把 `state` 从 `connected` 纠正为 `disconnected` 后，`streamStateStale` 仍保留（轮询不清理、也不新增提示），三提示数量不变（silent 0/gap 1/lost 0）——**不双重、不打架**；保留 stale 的理由成立（轮询不带 `message`/`code`）。
- **R1（文案 overclaim）**：判据只能证明「有非计数帧被丢」，可能是 `state`，也可能是 `dropped`/`event`。实测：停摆时丢 1 个 `data` + 1 个 **`dropped`** 帧（没丢任何 state），提示照样写「期间有状态帧被丢弃」——假警报。建议改为「有非计数帧（状态/丢弃通知）被丢弃，状态与错误原因可能不同步」。
- **R2（可见性耦合）**：stale 行只挂在丢行提示内部（`terminal-view.js:440`、`:455`）。实测新连接 `gap=0`、只丢 1 个 state 帧 → `streamStateStale=true` 但 `dsl-presence-stream-stale` 节点数 **0**，界面看不到。建议独立节点，或并入断流/不可恢复提示。

### 5. 回归与变异

| 项 | 基线 `029cffa`（本轮重跑） | 改动后 |
|---|---|---|
| 用例 | **776** | **791**（+15：Host 4 + 客户端 11） |
| 通过 / 失败 | 773 / **3** | 788 / **3** |
| 失败项 | architecture L0 清单；locale 指向 detail 文档；`docs/DETAIL.md` 不存在 | **逐条相同** |
| `node scripts/build-client.mjs` | — | `client.js generated regions already up to date` |

变异 20 组（每条只跑对应用例文件；客户端变异先构建；跑后源码与 `client.js` 从备份还原、sha256 复核）：

| # | 变异 | 结果 | 被杀于 |
|---|---|---|---|
| H1 | `streamDroppedLines += frameLineCount` → `+= 0` | 红 | 背压-行数 |
| H2 | 计数只挂 data、stats 不带 | 红 | 背压-stats 也带 |
| H3 | 快照不豁免闸门 | 红 | 背压-快照豁免 |
| H4 | 每帧 send 两次 | 红 | 背压-不多发帧 |
| C1 | 删掉 data 帧的 `#trackStreamAccounting` | 红 | 9 条客户端用例 |
| C2 | `streamGapLines +=` → `=` | 红 | 提示-不刷屏 |
| C3 | 算缺口不减本帧行数 | 红 | 正常速率 + 9 条 |
| C4 | 快照不清缺口 | 红 | 重连 / 重载 / 缓冲溢出 |
| C5 | `reloadStream` 不换 socket | 红 | 重载顺序 |
| N-B1 | 去掉静默判据（恒返回 0） | 红 | 3 秒中断 |
| N-B1b | 阈值设 0 | 红 | 150 行/秒不误报 |
| N-B1c | 去掉 SSH 豁免 | 红 | 3 秒中断（SSH 断言） |
| N-S1 | 不显示不可恢复提示 | 红 | 缓冲溢出可见 |
| N-S2 | 不识别 state 被丢 | 红 | 状态帧被丢 |
| N-S3a | 先清缺口再开流 | 红 | 重载顺序 |
| N-S3b | `reloadStream` 恒真 | 红 | 重载顺序（失败分支） |
| N-S4 | 清空不复位缺口 | 红 | 清空复位 |
| N-N3 | 相等 seq 也判缺口 | 红 | 重复/回退 seq |
| **X1**（我补） | **阈值 0** | 红 | 150 行/秒不误报 |
| **X2**（我补） | **三提示合并（gap>0 时静默节点不渲染）** | 红 | 3 秒中断（共存断言） |

说明：开发未留 18 组的精确 diff，我按其表描述逐条实现了等价变异；结果与「全部被杀红」的自述一致。

### 6. 实跑命令与数字（独立于开发自述）

- `node scripts/bench-stream-backpressure.mjs`：停摆段 13.814 s 触顶、丢 45 帧 / 10 890 行、恢复 46 ms、客户端缺口 10 890 = Host 10 890；`normalRate` 150 行/秒、65 data → **67 send**、0.058 MiB、gap 0 / silent 0；`permanentSilence` **3 067 ms** 判静默、Host 送出 **0 帧**、恢复 **62 ms**、缺口 **3 300 = 3 300**。
- 场景脚本（真 `host/stream.js` + 真 `client.js`，消费者用 `bufferedAmount` 模拟）：静默 3 022 / 3 037 ms；恢复首帧 22 / 23 ms；3.6 s + 2 s 误报 0；三提示 1/1/1；`clear` 后不可恢复保留 300、丢行消失；SSH idle 0 提示 vs 串口 1 提示；`state` 帧被丢 → stale true → 完整 state → false。
- `node scripts/bench-serial-frame-rate.mjs 3 0.65`：上一轮 23 帧/秒；本轮未改合帧/节流/上限，帧率口径不变（本卡未动 Host）。

### 7. 基准哈希（临时改动已还原）

评审开始与结束时 `git status --porcelain` 均为 **12 个 `M` + 3 个 `??`**；临时脚本（`.review2-scenarios.mjs`、`.review2-mutate.ps1`、`.review2-probe.mjs`）与基线副本已删除；变异/场景期间对 5 个源码文件的临时改动全部从备份还原。`node scripts/build-client.mjs` 复核为 `generated regions already up to date`。上一节的哈希表对应上一轮；本轮起算哈希如下（`host/stream.js`、`test/stream.test.mjs`、`test/stream-backpressure.test.mjs`、`client-src/lib/no-model.js` 与上一轮相同）：

| 文件 | sha256 | `git hash-object` |
|---|---|---|
| `host/stream.js` | `C572046C7F13B8574FE8D7C6C4269827AEBA4FF32E58AB07A90AFB34110C37B1` | `247c7b8ffa85a33cc6c8fa313062b11f2e94aa5c` |
| `client.js` | `4DC25FF4BF490BC39F6006D03313559573ED592B7C63B7F795A0B2A77EB7220D` | `668bccb26e31557b9e4b9521aa21d5c116a35c0a` |
| `README.md` | `52253DB4C74F4A698FE4E6EEF1895036DDF7A1A73803A360674F797A0BCE5306` | `d251e901524f0f1155962d07f485f5a9fd2f4c3e` |
| `client-src/lib/i18n.js` | `7477345B2460AFB7337264CB63DF814E1137ED1F34149FB9AE9885766621924A` | `a24be855e49269a9138506142908bcd4c760ee96` |
| `client-src/lib/model-constants.js` | `9653665EDE24028DEA28EBB9D4FC883E2206719212FE7256F00025A982AD6861` | `24f0da9b953a153c28ebb47716ba67387d9e6de9` |
| `client-src/lib/no-model.js` | `C44C190188E4F0962E53A0DC219E66F37895463CFD0BB09C6216D1B0F57CD27C` | `ef811320b62edd3dd2b337412247703fe6ec0207` |
| `client-src/lib/panel-css.js` | `F7618BB640A9F5E991E01FB893F7E520796AC25F6EEB3E06102B3C1D14C9790B` | `6886282b8b9c2f6136b7accd735c8f2c9b564b45` |
| `client-src/lib/snapshots.js` | `FF3D2E8B9DA654FE5CB62E321D058814A14134DC9447B9DB15426095C55A7D29` | `426dce94258872b1a51d02187864014017ee08e2` |
| `client-src/model/serial-log-model.js` | `D9727A724DD76440D19FC7B3E0A62E7B7850DB06E85DF9D0B3988CA4D96C834E` | `f8a0e9a877216acf72da2b08f3d176cd503704bc` |
| `client-src/model/session-view.js` | `EF3FFE340854C119F75712FECB210B0AB59B9574E5B658AF000F46FDABF1CB04` | `72135420dfdae8f4c4bd71c9afead33edd1c29fa` |
| `client-src/ui/terminal-view.js` | `CE202B2037D49FEAACE43737A383A94B82137507C1F63D7BED03DAC0A77096B6` | `73bbd86e863617617873f86b34ea361b9387f7cd` |
| `test/stream.test.mjs` | `125DDC168D4E71FCF73388B6B040849631461E0DE1AF2E7B643B464DBC65F721` | `fee4a8dfc1f31f8cda908bb722fb4f711f1e06f8` |
| `test/stream-backpressure.test.mjs` | `B7445AFE533DBBCC2E3FD9239ADE427E7EB58F162F238F94B25BBB4CE526C686` | `803acda96506b536de24067c3a6cee38281669d0` |
| `test/stream-gap-client.test.mjs` | `039E1F8E7AEA71EF5A8A6AEA7F8B23836698371E6CD0A6FF406F04E2F470D721` | `25fc36a88d2846f99598eba2b43981d6ce94da6c` |
| `scripts/bench-stream-backpressure.mjs` | `1B941643E2034E0B84BE843D84B9B45BD81C71F6BEB6C5CC2C00DB6D59CEEA93` | `732f43a4922a4b7fe99441d14368f5eec07938e9` |

### 8. 剩余风险（本轮未展开）

1. 未接真机、未在 DSH 桌面端眼看渲染：静默判据与提示都用真 `client.js` 模型/面板树验证，消费者是模拟的 `bufferedAmount`；浏览器内核发送缓冲、真实半开链路时序未测。
2. 后台标签「密集节流」（Chrome 5 min 后 1 min 一次定时器）下，ticker 可能在排队的 WS 消息之前跑，理论上会闪一条误报；3 s 阈值 + 1 s ticker 已把窗口压小，但真实浏览器未验。
3. `aria-live="polite"` 的秒数每秒更新仍会被读屏器每秒播报一次（开发自述已列，属可访问性取舍）。
4. R1/R2 两条文案/可见性残余（见 §4），建议下一轮顺手改，不影响本卡验收。
