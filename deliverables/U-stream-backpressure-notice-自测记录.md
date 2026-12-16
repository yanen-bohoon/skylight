# 背压丢帧要能被界面发现 · 自测记录

- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/backpressure-notice`
- 基线提交：`029cffa`（改动前工作树干净）
- 环境：Windows x64，Node `v24.15.0`，测试命令 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）
- 约束遵守：未对真实设备读写、未动桌面端、未改 `host/serial-transport.js` 关闭逻辑、未改合帧 33 ms / 面板节流 100 ms / 2000 行与 256 KB 上限 / 渲染预算（200 行窗口与长行裁剪）、未往 `docs/` 写任何东西。

结论先说：**8 MiB 闸门丢掉的帧与行数现在在 Host 侧有账，且这份账搭在每一帧上；客户端用相邻两帧的累计计数相减就能算出缺口，因此不存在“提示帧自己也被丢掉”的失败模式。** 实测：消费者停摆 15.8 s、丢 44 帧共 10 648 行后恢复，恢复后第一帧（48 ms 内）就把这 10 648 行带到客户端并显示为一条常驻提示；正常速率（150 行/秒 × 80 字符）下提示不出现、帧数一帧不多。

> 评审退回后补了两件事，详见 **§11**：①（阻断 B1）客户端加「多久没收到帧」判据，永久静默时也会显示「数据流已中断 N 秒」（实测 3.06 s 出现），并修 S1–S6；② 用例数从 785 增加到 **791**（失败集合仍与基线相同）。


---

## 1. 新增字段与语义（只新增，未改既有字段）

新增 4 个字段，同时出现在 `data`、`snapshot`、`stats` 三种帧上，全部是**本连接**的累计值，由 `host/stream.js` 的发送闸门维护：

| 字段 | 类型 | 语义 |
|---|---|---|
| `streamSeq` | 正整数 | 本连接上被“提供”过的第几帧。`data`/`snapshot`/`stats` 各占一个号，**被丢弃的也占号**。每次 WebSocket 升级从 1 重新开始 |
| `streamLines` | 非负整数 | 本连接累计提供的日志行数。只累加 `data` 帧的行；快照里的行是重发，不计入 |
| `streamDroppedFrames` | 非负整数 | 本连接被闸门丢掉的帧数，含 `state`/`event`/`dropped` 这类不占序号的帧 |
| `streamDroppedLines` | 非负整数 | 本连接被丢掉的帧里的日志行数，只含 `data` 帧的行，所以它和用 `streamSeq`/`streamLines` 算出的缺口严格相等 |

为什么这样选：

1. **为什么不是“一条提示帧”**：难点正是消费者停摆时提示帧自己也被同一个闸门丢掉。把计数搭在每一帧上后，提示不再是“一条可能丢失的消息”，而是“任意送达帧里都带着的累计账”。
2. **为什么 `seq` 和累计行数都要**：`streamSeq` 能指出“中间少了几帧”（包括不带行的 `stats` 帧），`streamLines` 才能给出精确行数。只有 `seq` 会说不清一帧丢了几行，只有 `streamLines` 会漏报不带行的帧被丢。
3. **为什么不改既有字段**：`stats.totalLines` 是**会话**累计（含环形缓冲丢掉的），`stats.droppedLines` 是**环形缓冲**丢的，`snapshot.lines` 是权威重发；新字段是**流层**（背压）口径，含义完全不同，所以另起一组 `stream*` 名字，一个既有字段的含义都没动。
4. **不占序号的帧**：`state`/`event`/`dropped` 不参与 `streamSeq`，所以丢它们不会让客户端误以为日志行断了；它们的后果与补偿见 §6。
5. 计数只是字段，**不发额外的帧**：正常速率下 `N 帧进 = N 帧出`（§3 实测 65 个 data 帧 → 67 次 send，其中 1 快照 + 1 stats 心跳）。

服务端字段由 `host/stream.js` 生成；客户端消费在 `client-src/model/serial-log-model.js` 的 `#trackStreamAccounting`。

## 2. 停摆 → 触顶丢帧 → 消费者恢复 实测序列（含时间戳）

复现：`node scripts/bench-stream-backpressure.mjs`（真 `host/stream.js` 闸门 + 真 `client.js` 模型与面板；只有“消费者”是模拟的：`bufferedAmount` 涨落代表浏览器读积压）。本次运行：模拟 0.65 MB/s 一档，实测 **0.70 MB/s / 5 974 行/秒**。

| 相对 t0 | 事件 |
|---|---|
| 0 ms | 开始按 33 ms 一帧投递（每帧 242 行 × 80 字符），消费者停摆（一个字节都不读） |
| **13 813 ms** | `bufferedAmount` 越过 8.0 MiB → **开始丢帧**（表中 0.65 MB/s 的 12.9 s 同量级） |
| **15 833 ms** | 消费者恢复：每 50 ms 读 1.6 MiB |
| **15 881 ms** | **恢复后第一帧送达**（此时缓冲 6 605 KiB），距恢复开始 48 ms |
| 15 881 ms | 停止投递，补一帧 `stats` 心跳 |

同一窗口内的账：

| 项 | 值 |
|---|---|
| 提供帧 / 行 | 341 帧 / 82 522 行（+首帧快照后共 342 个序号） |
| 丢弃帧 / 行 | **44 帧 / 10 648 行** |
| 恢复前最后一帧送达 | `streamSeq 297`、`streamLines 71 632`、`lines 242` |
| 恢复后第一帧 | `streamSeq 342`、`streamLines 82 522`、`streamDroppedFrames 44`、`streamDroppedLines 10 648` |
| 客户端算式 | 82 522 − 71 632 − 242 = **10 648** |
| 面板提示 | 1 条：`数据不连续：已丢弃 10648 行`，`data-dsl-stream-gap-lines = 10648` |
| 模型字段 | `streamGapLines = 10648` |
| 恢复后的 `stats` 心跳 | `streamSeq 343`、`streamDroppedFrames 44`、`streamDroppedLines 10 648`（**没有 data 帧也能把账送达**） |

即：缺口被 Host 精准记账（按行，不是按帧），客户端不需要任何“补发”就能自己算出来，且恢复后第一帧即送达。

## 3. 正常速率对照（150 行/秒 × 80 字符）

同一脚本的对照段（消费者随到随读）：

| 项 | 值 |
|---|---|
| 时长 / 行数 | 3 037 ms / 455 行（实测 **150 行/秒**） |
| 帧数 | 65 个 `data` 帧进 → 67 次 send（1 快照 + 65 data + 1 stats 心跳），**没有额外帧** |
| 缓冲峰值 | 0.058 MiB（远低于 8 MiB 闸门） |
| 提示 | **0 条**，`streamGapLines = 0` |
| 最后一帧（stats） | `streamSeq 67`、`streamLines 455`、`streamDroppedFrames 0`、`streamDroppedLines 0` |

帧率另测（`node scripts/bench-serial-frame-rate.mjs 3 0.65`）：**22 帧/秒**，与 README 里合帧后的 23 帧/秒一致；本卡只在既有帧上加字段，没有改动合帧节奏，也没有提高发帧频率。

## 4. 为什么“最终一定能发现”而不是“多半能”

- 客户端只依赖**已送达**的帧：`丢弃行数 = 本帧.streamLines − 上一帧.streamLines − 本帧.lines.length`。任何一帧到达就能算，被丢掉的帧根本不需要到达。
- 恢复后**第一帧**就带最新账（实测 48 ms）；即使下一帧是 `state`/`event` 这类不带计数的帧，下一个 `data`/`stats`/`snapshot` 也会带。
- Host 的 `stats` 心跳每秒一帧（`DEFAULT_STATS_INTERVAL_MS = 1000`），串口空闲时也不停，所以停摆解除后 **≤1 个心跳周期内必然有一次“带最新计数的帧”送达**——这就是“至少成功送出一次”的保证，且没有为此新增任何帧。
- 旧 Host（不带这些字段）→ 客户端基线留空，提示永不出现（不误报）。

## 5. 重连 / 重订阅后的语义

- 计数是**本连接累计**，不是全局：每次 WebSocket 升级从 `streamSeq = 1`、`streamLines = 0` 重新开始，第一帧是快照。
- 客户端把快照当**重新定基**：整段换成 Host 环形缓冲内容并清掉提示。所以**重连不会被报成断流**（用例 D），**也不会漏报**：停摆期间丢的行在重订阅时由快照补回（只要还在环形缓冲里）；缓冲本身溢出是既有 `droppedLines`（环形缓冲上限）的语义。
- 提示上的动作「重新加载会话」= `reloadStream`：关旧 socket、开新 socket、拿新快照（用例 E 断言 socket 数 +1 且提示消失）。

## 6. 边界与取舍结论

- **阈值 8 MiB：默认不动。** 数据：0.65 MB/s 约 12.9 s 触顶、2.7 MB/s 约 3.1 s、消费者 0.4 MB/s 时约 33 s——它对应的是“消费者长时间停摆”，不是慢一拍；一帧最多 2000 行 / 256 KB，8 MiB ≈ 40 帧 ≈ 1.3 s 的帧量，已是最小可用缓冲。调小会把一次长重绘误判成停摆；调大只是让 Host 多占内存。**要改由 owner 定**，本次只给数据，没有擅自动。
- **丢 `state` 帧：不单独补偿。** 客户端本来就每 2 s 拉 `serialLog/session/list` 并把 Host 的 `state` 合并进记录（`#mergeRecordInfo`），所以状态不同步最多持续 ~2 s。单独补偿要引入“保留最新 state + 恢复后按序重放”的规则，成本大于收益。代价：停摆期间丢掉的 `state` 帧让界面最多滞后一个轮询周期，同一窗口内的中间态（例如断开又立刻连上）会被跳过。
- `event`/`dropped` 帧不占 `streamSeq`，丢它们不会误报；其丢失由 `stats.droppedLines` 与 2 s 轮询纠正。

## 7. 新增用例（首轮 9 条；评审退回后累计 15 条，新增的 6 条见 §11.5）

新增用例：

| # | 文件 | 用例 |
|---|---|---|
| 1 | `test/stream-backpressure.test.mjs` | 停摆时丢掉的每一行都记进账，行数不是只数帧 |
| 2 | 同上 | 恢复后送达的第一帧一定带最新计数（stats 也带） |
| 3 | 同上 | 快照始终尝试，且计数复位到新连接的基线 |
| 4 | 同上 | 正常速率下只多字段，不多发帧 |
| 5 | `test/stream-gap-client.test.mjs` | 两帧之间的缺口算出准确行数，并显示一条常驻提示 |
| 6 | 同上 | 持续丢帧只更新同一条提示的计数，日志区不刷屏 |
| 7 | 同上 | 正常速率下不出现提示 |
| 8 | 同上 | 重连 / 重订阅的快照清掉提示，不把重连报成断流 |
| 9 | 同上 | 动作真的重订阅，新连接重新定基后提示消失 |

变异验证（一次性脚本打了 9 处定点变异，逐条只跑对应用例；**全部变红**，随后源码与 `client.js` 已还原）：

| 变异 | 改动 | 期望被杀 | 结果 |
|---|---|---|---|
| H1 去掉行数记账（只数帧） | `streamDroppedLines += frameLineCount(frame)` → `+= 0` | 用例 1 | **RED**（exit 1） |
| H2 计数只挂 `data`、`stats` 不补 | send 时仅 `data` 帧附加计数 | 用例 2 | **RED** |
| H3 快照不再豁免 | 停摆时连 `snapshot` 也丢 | 用例 3 | **RED** |
| H4 每帧多发一份原始帧 | send 两次 | 用例 4 | **RED** |
| C1 data 帧不更新基线 | 删掉 `#trackStreamAccounting` 调用 | 用例 5 | **RED** |
| C2 缺口不累加 | `streamGapLines += lostLines` → `=` | 用例 6 | **RED** |
| C3 算缺口不减本帧行数 | 正常速率误报 | 用例 7 | **RED** |
| C4 快照不清缺口 | 重连被当断流 | 用例 8 | **RED** |
| C5 `reloadStream` 不重订阅 | 只清计数不换 socket | 用例 9 | **RED** |

原始结果（一次性脚本输出）：9 条记录全部 `testExit: 1, verdict: "RED (用例杀死变异)"`。复跑方式：手动应用上表任一处改动，再跑

```powershell
node --test --test-isolation=none --test-name-pattern="停摆时丢掉的每一行都记进账" test/stream-backpressure.test.mjs
node --test --test-isolation=none --test-name-pattern="两帧之间的缺口算出准确行数" test/stream-gap-client.test.mjs
```

客户端变异需先 `node scripts/build-client.mjs` 再跑（`client.js` 是构建产物）。

## 8. 既有测试与构建

| 项 | 基线 `029cffa` | 改动后 |
|---|---|---|
| `npm test` | 776 条：**773 通过 / 3 失败** | **791 条：788 通过 / 3 失败**（评审退回后从 785 增至 791，见 §11） |
| 失败项 | 3 条全部依赖 `docs/`（`docs/ARCHITECTURE.md` 的 L0 清单、`docs/DETAIL.md`、locale 指向的 detail 文档）。本工作区 `docs/` 被 `.gitignore` 忽略、只有两张 png，属既有环境差异 | **完全相同的 3 条**，无新增失败 |

- 新增 15 条用例（4 条 Host + 11 条客户端）全部通过（776 + 15 = 791），**与基线一致（失败集合不变）**。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；`test/client-src-drift.test.mjs`、`test/client-src-isolation.test.mjs`、`test/architecture.test.mjs` 均通过。
- 新增/改动的文件均为 UTF-8、LF、无 BOM（`client.js` 由构建脚本按 UTF-8/LF 写出）。

改动文件清单：

- `host/stream.js`：发送闸门记账 + 4 个新字段（搭在 data/snapshot/stats 上）
- `client-src/model/serial-log-model.js`：`#trackStreamAccounting`、`reloadStream`、记录字段与快照镜像
- `client-src/model/session-view.js`、`client-src/lib/snapshots.js`、`client-src/lib/no-model.js`：字段与空模型
- `client-src/ui/terminal-view.js`、`client-src/lib/panel-css.js`、`client-src/lib/i18n.js`：常驻提示与文案
- `client.js`：构建产物
- `test/stream.test.mjs`（既有用例改为断言“新增字段 + 既有字段不变”）、`test/stream-backpressure.test.mjs`、`test/stream-gap-client.test.mjs`、`scripts/bench-stream-backpressure.mjs`
- `README.md`：新增「背压丢帧与断流提示」一节（字段表、检测机制、重连语义、阈值与 state 取舍）

## 9. 未覆盖项

- 没有接真机，也没有在 DSH 桌面端里肉眼看渲染：实测是“真 `host/stream.js` + 真 `client.js` 模型 + 真面板树”，消费者用 `bufferedAmount` 模拟；浏览器 layout/paint 与内核发送缓冲的真实行为未测。
- 阈值 8 MiB 是既有常量，本次没有调整、也没有测真实浏览器的内存占用拐点。
- “丢 `state` 帧后 2 s 内由轮询纠正 `state` 本身”仍无专门用例（§11 补的是「状态可能不同步」的识别与提示，不是轮询本身）；`message`/`code` 不被轮询兜底，属已知取舍（§11.4 S2）。
- `ws.send` 同步抛错、连接关闭瞬间的在飞帧（`host/serial-transport.js` 那条路径）不在本卡范围，未覆盖。
- SSH 终端流（`host/ssh-terminal-stream.js`）不加这些字段——本卡只覆盖串口日志流。
- 长稳（1 MB/s 长时间）与多窗口并发场景未跑。

## 10. 复现命令

```powershell
# 全量测试
npm test

# 只跑本卡新增用例
node --test --test-isolation=none test/stream-backpressure.test.mjs test/stream-gap-client.test.mjs

# 停摆 → 触顶丢帧 → 恢复 的端到端实测（约 20 s，含正常速率对照）
node scripts/bench-stream-backpressure.mjs

# 帧率对照（合帧后 ~23 帧/秒）
node scripts/bench-serial-frame-rate.mjs 3 0.65

# 重建 client.js（改了 client-src 之后）
node scripts/build-client.mjs
```

## 11. 评审退回修订（B1 阻断 + S1–S6 建议）

评审报告：`deliverables/U-stream-backpressure-notice-评审报告.md`。逐条改法与证据如下。

### 11.1 阻断 B1：补「多久没收到帧」判据（与「丢行」不同语义）

- **机制**：客户端在 `#handleFrame` 记录 `streamLastFrameAt`（`#openSocket` 时也起算，所以「订阅后一帧都没有」同样能被发现），复用既有 1 s ticker 检查：`state === 'connected'` 且 socket 在 且 `now - streamLastFrameAt >= STREAM_SILENT_TIMEOUT_MS` → `streamSilentMs` 非 0 → 日志区显示「数据流已中断 N 秒」。任何一帧到达立即清零。
- **阈值 3 s 的理由**：Host 连接期间每秒一帧 `stats`（`DEFAULT_STATS_INTERVAL_MS = 1000`，串口空闲也发），3 s = 连丢 3 个心跳；一次长重绘是百毫秒量级，不会踩到这个线；判据跑在 1 s ticker 上，所以最早 3–4 s 出现（实测 3.02–3.07 s）。再小（如 1 s）会把「一次后台标签节流」误判成卡死；再大就错过「用户以为日志只是没输出」的窗口。
- **不误报的三条边界**：① 只对 `state === 'connected'` 且开流中的会话算，`waiting-device`/`reconnecting`/`disconnected`/`flashing` 等预期离线状态不计（Host 本来就停心跳）；② 只对串口（`transport !== 'ssh'`）——SSH transcript 流没有每秒心跳，空闲是正常节奏（用例里带一条 `ssh-1` 会话钉住这条豁免）；③ `event`/`state` 这类非计数帧也算「链路还活着」，照样清零。

### 11.2 永久静默实测序列（闸门钉死在 8 MiB 之上，Host 一帧都送不出去）

`node scripts/bench-stream-backpressure.mjs` 的 `permanentSilence` 段（真 `host/stream.js` + 真 `client.js`；订阅快照与一帧 stats 先送达，之后把 `bufferedAmount` 钉在 8 MiB+1）：

| 相对 t0 | 事件 |
|---|---|
| 0 ms | 快照 + 一帧 `stats`（`bytesPerSecond 1200`）已送达；钉死缓冲 |
| 0–3069 ms | 持续投递 `data`/`stats`，Host **送出 0 帧** |
| **3069 ms** | 客户端判出静默（`streamSilentMs 3020`），日志区出现 **1 条**「数据流已中断 3 秒」 |
| 3070 ms | 消费者恢复（缓冲读空），生产继续 |
| **3131 ms** | 恢复后第一帧送达：客户端算出缺口 **3300 行**，与 Host `streamDroppedLines 3300` 严格相等；「中断 N 秒」消失，「已丢弃 3300 行」出现 |

静默期间界面状态（`during`）：`state = connected`、`bytesPerSecond = 1200`（**停在旧值**，正是评审说的「看起来还活着」）、`streamGapLines = 0`、`streamSilentMs = 3020`；提示计数 `silent: 1 / gap: 0 / lost: 0`。

### 11.3 三条提示怎么共存

三个独立节点，判据与生命周期各自独立，互不覆盖：

| 提示 | `data-dsl-*` | 判据 | 何时消失 |
|---|---|---|---|
| 数据流已中断 N 秒 | `stream-silent` | B1 超时判据 | 收到任何一帧 |
| 数据不连续：已丢弃 N 行 | `stream-gap` | 累计计数缺口 | 新快照到达（重定基）或用户清空 |
| Host 缓冲已溢出：N 行不可恢复 | `stream-lost` | 既有 `droppedLines > 0` | `droppedLines` 归零（Host 侧）前一直在 |

- 静默 → 恢复的瞬间两条会**同时可见**（上表 3131 ms 那一刻：silent 消失、gap 出现，测试与 bench 都有断言/记录）；持续丢帧时 gap 计数原地变大，不追加日志行。
- 丢行提示里还会附一行 `data-dsl-stream-stale`（「期间有状态帧被丢弃，状态与错误原因可能不同步」），见 11.4 S2。

### 11.4 六条建议逐条

| 编号 | 评审问题 | 本轮改法 | 证据 |
|---|---|---|---|
| **S1** | 重载在缓冲溢出时把缺口清掉，`droppedLines` 在界面不可见 | **保留并展示**：新增「Host 缓冲已溢出：N 行不可恢复」提示（`stream-lost`，数据来自既有 `droppedLines`）；重载后它继续显示。当前连接的 `streamGapLines` 仍由新快照清零——那部分确实被快照补回（只要还在缓冲里）。 | 用例「缓冲溢出: droppedLines 在日志区可见，重载也不会假装补齐」；变异 N-S1 红 |
| **S2** | 丢掉的 `state` 帧里 `message`/`code` 轮询不兜底 | 识别 + 明说：用 Host 的 `streamDroppedFrames` 增量与 `streamSeq` 缺口比较，差额 > 0 即说明「不占序号」的 `state`/`event` 帧被丢 → `streamStateStale = true`，丢行提示里附一行「状态与错误原因可能不同步」；一帧完整 `state`（带 message/code）到达即解除。不扩 RPC 契约。 | 用例「状态帧被丢: …」；变异 N-S2 红 |
| **S3** | `reloadStream` 先清缺口再开流，开失败提示凭空消失 | 只清基线（`streamSeq`/`streamLines`/`streamDroppedFrames`），**缺口留给新快照清**；返回 `record.socket !== null`（开流失败 → `false`）。 | 用例「重载先保证据再换流…」把 `connection.openWebSocket` 改成抛错，断言返回 `false` 且缺口/提示保留；变异 N-S3a / N-S3b 都红 |
| **S4** | 清空日志不复位缺口 | 按调度方要求**复位**：`clear` 把 `streamGapLines` 归零（丢行提示消失），但**保留流基线**，否则清空后第一帧会被当成新基线、把之后的缺口吞掉。缓冲溢出的「不可恢复」提示不受影响（行确实已不在 Host 缓冲里）。 | 用例「清空日志: …复位…之后的缺口照常检出」；变异 N-S4 红 |
| **S5** | 变异 N3（相等 `streamSeq` 也判缺口）存活 | 补用例「重复或回退的 streamSeq 不重复计账，也不清掉已有缺口」：同一帧重放、相等 seq 但累计行数虚高、回退 seq 三种情况都断言「不产生新缺口、不清已有缺口」。 | 变异 N-N3（`<=` → `<`）红 |
| **S6** | README 的帧数口径与「8 MiB ≈ 40 帧 ≈ 1.3 s」需要前提 | 改成可复核口径：`bench-stream-backpressure.mjs` 的 `normalRate` 段（150 行/秒、7 行/帧、3 s）里 65 个 `data` 帧进 → `sent: 67`（1 快照 + 65 data + 1 stats 心跳），并给 `notices`/`silentNotices`/`bufferedMiB` 字段；容量改成「8 MiB ≈ 32 个满帧，实测小帧（242 行）触顶到恢复约 2 s，0.65 MB/s 约 13 s 触顶」。 | README「背压丢帧与断流提示」§新增字段最后一段与阈值段 |

### 11.5 本轮新增用例（6 条，累计 15 条）与 S5 的 N3 用例

| # | 文件 | 用例 | 变异（必红） |
|---|---|---|---|
| 10 | `test/stream-gap-client.test.mjs` | 断流判据: 3 秒收不到任何帧就报「中断 N 秒」，与丢行提示同时存在，来帧即消失（含空闲 SSH 不误报断言） | N-B1（去掉判据）、N-B1c（去掉 SSH 豁免） |
| 11 | 同上 | 断流判据: 150 行/秒连续 3.6 秒 + 2 秒空档（< 3 s）不误报 | N-B1b（阈值设成 0） |
| 12 | 同上 | 缓冲溢出: `droppedLines` 在日志区可见，重载也不会假装补齐 | N-S1 |
| 13 | 同上 | 状态帧被丢: 用 Host 丢帧总数识别「状态可能不同步」，state 帧到达后清除 | N-S2 |
| 14 | 同上 | 清空日志: 丢行提示与计数复位，但流基线保留，之后的缺口照常检出 | N-S4 |
| 15 | 同上 | 重复或回退的 `streamSeq` 不重复计账，也不清掉已有缺口（S5 的 N3 用例） | N-N3 |

（第 5 条原「动作真的重订阅」用例按 S3 改写成「重载先保证据再换流……」，不再单列。）

### 11.6 变异表（18 条，全部被杀红）

复跑命令（客户端变异需先 `node scripts/build-client.mjs`）：

```powershell
node --test --test-isolation=none --test-name-pattern="<pattern>" test/stream-gap-client.test.mjs
node --test --test-isolation=none --test-name-pattern="<pattern>" test/stream-backpressure.test.mjs
```

| 变异 | 结果 |
|---|---|
| H1 去掉行数记账（只数帧） / H2 计数只挂 data / H3 快照不豁免 / H4 每帧多发一份 | 4 条 **RED** |
| C1 data 不更新基线 / C2 缺口不累加 / C3 不减本帧行数 / C4 快照不清缺口 / C5 reload 不换 socket | 5 条 **RED** |
| N-B1 去掉超时判据 / **N-B1b 阈值设 0** / N-B1c 去掉 SSH 豁免 | 3 条 **RED** |
| N-S1 永久丢失提示不显示 / N-S2 不识别状态帧被丢 / N-S3a 先清缺口再开流 / N-S3b reload 恒真 / N-S4 清空不复位 / **N-N3 相等 seq 也判缺口** | 6 条 **RED** |

原始结果：一次性脚本输出 18 条 `testExit: 1, verdict: "RED (用例杀死变异)"`（脚本已删除，源与 `client.js` 还原后构建为 `generated regions already up to date`）。

### 11.7 报告里问的三个问题（直接回答）

1. **永久静默下用户现在能看到什么**：日志区一条红色常驻提示「数据流已中断 N 秒（收不到 Host 任何帧）」，正文写明「日志、状态与速率都停在最后一帧上，等待不会自己恢复；连接或消费端可能已卡死」，带「重新加载会话」按钮；实测 3.07 s 出现。同时界面其余部分保持停摆前的旧值（RX 仍显示 1.2 MB/s）——这正是旧设计的误导，现在由这条提示点名。**静默期间被丢的行数不可知**（没有任何带账帧到达），所以不显示「已丢弃 N 行」，恢复后第一帧才补上真实数字（实测 3300 行）。
2. **两条提示怎么共存**：做成三个独立节点（`stream-silent` / `stream-gap` / `stream-lost`），各自判据与生命周期，互不覆盖；静默→恢复的瞬间会同时看到「已中断 N 秒」和「已丢弃 M 行」，随后前者消失。测试与 bench 都断言了「静默时 gap 提示仍在」「恢复后 silent 为 0、gap 为 1」。
3. **重载后丢弃数保留还是清零**：选**保留**。`droppedLines` 是 Host 环形缓冲的累计溢出，重载无法让它变小；清零会制造「补齐了」的错觉（评审 S1 的误导）。当前连接缺口 `streamGapLines` 由新快照清零——那部分确实被快照补回（只要还留在缓冲里）。所以重载后的界面是：断流/丢行提示消失（若已补齐）+ 「N 行不可恢复」继续保留（若已溢出）。

### 11.8 全量与构建（本轮）

- `npm test`：**791 条 / 788 通过 / 3 失败**，失败集合与基线 `029cffa` 逐条相同（仍是那 3 条依赖 `docs/` 的用例）。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`（模型/视图/i18n/CSS 改动均已重建）。
- 帧率对照：`node scripts/bench-serial-frame-rate.mjs 3 0.65` → **22–23 帧/秒**，与合帧后的既有口径一致；本卡没有改合帧/节流/上限/渲染预算。

### 11.9 本轮新增的未覆盖与残余风险

- 静默提示最早出现在 3–4 s（1 s ticker 粒度），不是即时；判据窗口本身也是 3 s。
- 静默期间的行数缺口**不可知**（没有带账帧），界面只报秒数，不编造行数；恢复后第一帧才给出精确值。
- SSH 面板不适用静默判据（空闲 transcript 正常）；SSH 侧的卡死仍依赖它自己的模型/重连逻辑，不在本卡。
- 提示文案每秒更新秒数：已用 `aria-live="polite"` 降噪，但读屏器仍会每秒播报一次；若嫌吵可改成分档（3/10/30/60 s）。
- 仍未接真机、未在 DSH 桌面端肉眼验证；消费者仍用 `bufferedAmount` 模拟（浏览器内核发送缓冲与真实半开链路的时序未测）。
- `host/serial-service.js` 的 `session/list` 仍不携带 `error`/`code`（S2 选择了「识别 + 明说」而不是扩 RPC），属已知取舍。

