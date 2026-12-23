# 点「断开」后立即本地冻结 · 自测记录（返修版）

- 工作区：`C:/Users/Administrator/orca/workspaces/dsh-io-workbench/disconnect-freeze`
- 基线提交：`7d5d57f`
- 环境：Windows x64，Node `v24.15.0`，测试命令 `npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）
- 评审输入：`deliverables/U-disconnect-freeze-评审报告.md`（阻断 1 + 必修 6 + 建议 7）
- 约束遵守：未改 RPC/WS 帧格式与既有字段含义；未动 `host/`；未改 `#trackStreamAccounting` 的记账算法；未碰真实设备、未关桌面端。

结论先说：**返修把「冻结窗口折回缺口」整套删掉了**。冻结窗口里的行本来就还在 Host 环形缓冲里，重拉快照会把它们补回来，所以现在改成**按事实对账**：快照补齐 → 什么都不报；快照也缺且 Host 自己报了永久丢失 → 只显示 Host 的数字（`Host 缓冲已溢出：N 行不可恢复`），客户端不再叠一份估算；决断不了 → 只显示一句**不含数字**的「断开期间可能有未显示的数据」。评审的 6 条必修连同守门用例一起改完；随后补上**冻结的客户端超时**（`FREEZE_TIMEOUT_MS = 5000`：宿主关闭上限 1800 ms + 一次往返与卡顿余量），超时自动解冻、提示「断开未响应，已恢复刷新」、不重发关闭请求。定向确认退回的两条（Q1 守卫把「日志流自己出错」当成结局、Q2 迟到结局提示残留）也已闭环：守卫现在只认 `closeOutcome` / `disconnected` 这两个真结局，迟到结局到达时撤掉「未响应」提示。现在 **19 条用例 + 24 处定点变异**全部通过（含「删掉静默豁免」、6 处超时变异与 Q1/Q2 的 3 处变异）。

---

## 0. 本次返修做了什么（对照评审单）

| 评审项 | 改法 | 守门用例 | 变异反证 |
|---|---|---|---|
| **B1 阻断：缺口双报** | 删掉两处 `frozenCarryLines` 折回；新增强制对账 `#reconcileFrozenWindow`（补齐/也缺/决断不了三态），数字只认 Host 的 `droppedLines` | 路径一/二/三、旧 Host 共 4 条 | M4（恒 recovered）、M5（恒 unknown）、M14（把折回加回来）全部红 |
| **F1 冻结提示替换 presence** | `terminal-view.js` 把冻结/恢复/「可能有」提示改成**叠加**节点，`presenceNode` 里的等待设备/歧义/重连分支原样保留 | 「冻结提示叠加而不是替换」 | M9（冻结时 presenceNode 返回 null）红 |
| **F2 重开流失败掐死旧流还说「已恢复刷新」** | `reloadStream` 改为**先开新流、成功后才关旧流**；失败时旧流与它的计数基线都保留，提示改成「断开失败，刷新未恢复」。换上的新流后来异步倒掉时，提示也会从「已恢复刷新」改口成「刷新未恢复」 | 「重开流失败：保留旧流并如实说…」 | M13（先关后开）、M15（不改口）红 |
| **F3 冻结中重载绕过冻结** | `reloadStream` 在 `streamFrozen` 时直接返回 false；面板上的「重新加载会话」按钮在冻结期间 `disabled` | 「冻结中重载不生效」 | M10（去掉冻结判断）红 |
| **F4 `clear()` 不清冻结账本** | `clear()` 一并复位 `frozenLines` / `frozenLinesAtFreeze` / `frozenReconcile` | 「清空日志后再来迟到的快照…」 | M11（只复位一半）红 |
| **F5 失败后停在 error、按钮是「连接」** | 失败回退后 `state = 'connected'`（会话还活着），主按钮回到「断开」= 重试关闭；失败原因移到 `closeFailure` 提示（含 code 与 Host 原话），不再打「连接错误」横幅 | 「失败回退·路径一」里的 state/按钮断言 | M12（恒 error）红 |
| **F6 静默豁免没有守门** | 不是改代码，是补用例：冻结 + 宿主推 `state:connected` + 静默 3.4 s → 0 误报；同场未冻结会话照报 | 「静默豁免…」 | M8（删掉 ticker 豁免）红 |
| S1 s2 断言空跑 | 先 `activateSession('s2')` 再断言，并 `assert.ok(paneOf(tree,'s2'))` | 「只有该会话冻结」 | — |
| S2 用例 3/4 用了人造快照 | 三态用例的快照都按真实 Host 行为构造（路径一含冻结窗口整段行） | 路径一/二/三 | — |
| S3 注释错位 | 帧类型集合与注释移到类声明之前，`normalizeGuardSnapshot` 签名换行恢复原样 | — | — |
| S4 view 里的测试专用字段 | `frozenFrames` → `frozenSkippedFrames`，**上了界面**（「已跳过 N 帧（到达但未显示）」）；`frozenLines` 不再进 view，只在模型内部对账 | 冻结时序用例断言文案 | — |
| S5 `EMPTY_SERIAL_SNAPSHOT` 未同步 | 补 `streamFrozen / frozenSkippedFrames / frozenReconcile / closeFailure` | — | — |
| S6 `event` 帧注释 | 注明是**防御性分支**（当前 Host 不发 `event` 帧） | — | — |
| S7 速率停在最后一帧 | 冻结提示正文补「画面与速率都停在最后一帧」 | i18n 用例 | — |

## 1. 新的对账口径（回答「冻结期间丢行怎么表达」）

冻结只是不再刷新：**行仍然在 Host 的环形缓冲里**，重拉快照就是 Host 整段缓冲，所以「冻结窗口丢了多少行」这个问题在正常路径上根本不成立。现在只有三种结论：

| 路径 | 判据（`#reconcileFrozenWindow`） | 界面表达 | 数字来源 |
|---|---|---|---|
| **快照补齐** | `快照行数 ≥ 点击时已知行数 + 冻结窗口行数`，或 `快照行数 ≥ 冻结窗口行数` | **不显示任何缺口/提示** | 无 |
| **快照也缺** | Host 在这一帧报的 `droppedLines` 比点击时**变大**了（环形缓冲溢出、永久丢失） | 显示既有的 Host 丢行卡「Host 缓冲已溢出：N 行不可恢复」；若流层缺口成立则由既有「数据不连续：已丢弃 N 行」显示 | **只用 Host 的 `droppedLines` / 流计数**，客户端不复算、不叠加 |
| **决断不了** | 快照比冻结窗口还短，且 Host 没报丢行 | 一条**不含数字**的提示：「断开期间可能有未显示的数据」+「重新加载会话」 | 无数字 |

「已跳过 N 帧（到达但未显示）」只出现在**冻结期间**的提示里，它数的是「到达过、但我们没显示」的帧，明确不是「丢了」，也不进任何缺口字段。

**旧 Host（快照没有 `streamSeq/streamLines`）**：`#trackStreamAccounting` 照旧提前 return（不误报），对账只靠两个老字段——快照行数与 `droppedLines`。实测走路径一（补齐 → 不报缺口），**不再出现 3 → 6 的翻倍**，也不存在「要重载两次才清」的情况。

## 2. 三条路径实测（真 `client.js` 模型 + 面板，路由模拟宿主时序）

| 场景 | 实测 |
|---|---|
| 冻结时序（未变） | 点击到冻结 `0.718 / 0.275 / 0.318 / 0.343 / 0.267 ms`（中位 **0.318 ms**，评审另测 0.165–0.432 中位 0.225，量级一致）；冻结后灌 2000 帧 / 20 000 行：`frozenSkippedFrames = 2000`、日志停在 200 行、`data` 帧重绘 **0 次**、0.0185 ms/帧 |
| 路径一：冻结 100 行 → `session/close-timeout` → 快照含这 100 行 | 解冻后 `gapBeforeSnapshot = 0`（不自创）、`reconcile = pending`；快照到达：`lines = 101`、`gapAfterSnapshot = 0`、`reconcile = recovered`、`droppedLines = 0`、缺口卡 0、丢行卡 0、「可能有」提示 0 |
| 路径二：冻结 6 行 → 快照只剩 2 行且 `droppedLines: 30` | `reconcile = missing`、`droppedLines = 30`（Host 的数字）、`streamGapLines = 0`（不叠加）、界面只有 1 张 `Host 缓冲已溢出：30 行不可恢复`，没有「已丢弃 N 行」双报、没有「可能有」提示 |
| 路径三：冻结 100 行 → 快照只有 10 行、`droppedLines` 不变 | `reconcile = unknown`、`streamGapLines = 0`、`droppedLines = 0`；界面 1 条「断开期间可能有未显示的数据 / 无法用新快照核对…重新加载会话会再取一次快照」，**文本里没有任何数字**（`hintHasDigits = false`） |
| 旧 Host：冻结 3 行 → 快照 3 行、无 `streamSeq` | `reconcile = recovered`、`gap = 0`、`lines = 3`、缺口卡 0（返修前这里是 3 → 6） |
| 重开流失败（F2） | 旧 socket `closed = false`（还在收数据）、`recovery = recovery-failed`、面板显示「断开失败，刷新未恢复 … session/close-timeout · driver still owns the port」；旧流下一帧照常追加，被跳过的 2 行由 Host 的 `streamLines` 差额报成 `streamGapLines = 2`（不是客户端估的）。另测：恢复成功后新流再抛 `error` → `recovery` 由 `resumed` 改口为 `recovery-failed`，提示变「刷新未恢复」 |
| 关闭失败后状态与按钮（F5） | `state = connected`、`dsl-pane-error` 0、卡片主按钮文案「断开」（再点=重试关闭） |
| 静默豁免（F6） | 冻结 + 宿主推 `state:connected` + 静默 3.4 s：冻结会话 `streamSilentMs = 0`、无中断提示；同场未冻结会话 `3028 ms` 并显示中断提示 |

## 3. 用例（19 条，`test/disconnect-freeze.test.mjs`）

| # | 用例 | 覆盖 |
|---|---|---|
| 1 | 冻结时序：点「断开」当场冻结，data 帧不再追加也不再重绘，关闭请求照发 | 冻结同步性、0 重绘、`已跳过 51 帧` 文案、关闭请求 |
| 2 | 状态帧仍被处理：冻结期间能收到「已断开」与失败结果，状态机不乱 | `state` 帧放行 |
| 3 | 失败回退·路径一（快照补齐）：不报缺口，冻结窗口的行由快照补回；state 回 connected、按钮是「断开」 | B1 / F5 / 恢复接收 |
| 4 | 失败回退·路径二（快照也缺）：缺口只认 Host 的 `droppedLines`，不叠加自己那份 | B1 |
| 5 | 失败回退·路径三（决断不了）：只说不含数字的「可能有未显示的数据」 | B1 |
| 6 | 旧 Host（快照没有 `streamSeq`）：对账照常，缺口不翻倍 | B1 / 旧 Host |
| 7 | 成功断开后迟到的 data 帧被直接忽略，不追加也不重绘 | 迟到帧 |
| 8 | 只有该会话冻结：另一个会话在同一次测试里仍正常刷新（s2 先激活再断言） | 会话级 / S1 |
| 9 | 冻结提示叠加而不是替换：冻结期间的歧义状态与刷新端口入口仍在 | F1 |
| 10 | 重开流失败：保留旧流并如实说「刷新未恢复」，不谎报已恢复 | F2 |
| 11 | 冻结中重载不生效：不换流、不解冻、不刷新（按钮 `disabled`） | F3 |
| 12 | 清空日志后再来迟到的快照：缺口与「可能有」的账都不复活 | F4 |
| 13 | 静默豁免：冻结 + `state:connected` + 3.4 s 不报中断，同场未冻结会话照报 | F6 |
| 14 | 文案进 i18n：中英都覆盖冻结、恢复结果与「可能有」提示 | i18n |
| 15 | 冻结超时：宿主永不回话 → 5 s 后自动解冻 + 「断开未响应，已恢复刷新」+ 不重发关闭 | 客户端超时 |
| 16 | 冻结超时：3 s 内收到 `disconnected` → 正常收尾、定时器被清、超时不触发 | 客户端超时 |
| 17 | 冻结超时：连续两次点「断开」只有一个定时器（重置不叠加），也不重发关闭 | 客户端超时 |
| 18 | 冻结超时不被「日志流自己出错」挡掉：socket error 后 5 s 照样解冻并提示 | 定向确认 Q1 |
| 19 | 超时之后迟到的 disconnected：撤掉「未响应」提示，只留真实结局 | 定向确认 Q2 |

## 4. 变异表（第一轮返修的 15 处，全部变红；超时 6 处见 §6.2、Q1/Q2 3 处见 §8.3，合计 24 处）

| 变异 | 改动 | 期望被杀 | 实测（红掉的用例号） |
|---|---|---|---|
| M1 冻结判断失效 | 冻结守卫加 `&& false` | 1 | **红**：1,2,3,4,5,6,8,10,12 |
| M2 `state` 也冻 | 帧类型集合加 `'state'` | 2 | **红**：1,2 |
| M3 关闭失败不回退 | 两处调用换成 `#publish()` | 3 | **红**：3,4,5,6,10,12,14 |
| M4 快照也缺时不认 Host 的账 | `dropDelta` 分支恒 false | 4 | **红**：仅 4 |
| M5 决断不了时谎报补齐 | `return 'unknown'` → `'recovered'` | 5 | **红**：仅 5 |
| M6 冻结全局化 | 置位改成遍历所有会话 | 8 | **红**：8,13 |
| M7 删英文冻结 key | `i18n.js` | 14 | **红**：仅 14 |
| **M8 删掉静默豁免** | `if (record.streamFrozen === true) continue;` → `false` | 13（评审 M9 反证） | **红**：仅 13（3.4 s 后中断提示出现） |
| M9 冻结提示替换 presence | `presenceNode` 在冻结时返回 null | 9 | **红**：仅 9 |
| M10 冻结中允许重载 | `reloadStream` 冻结判断恒 false | 11 | **红**：仅 11 |
| M11 `clear()` 只复位一半 | 保留 `frozenLines`/`frozenReconcile` | 12 | **红**：仅 12 |
| M12 失败后恒 error | `state` 恒 `'error'` | 3（F5 断言） | **红**：仅 3 |
| M13 重载先关后开 | 先 `#closeSocket` 再开 | 10 | **红**：仅 10 |
| M14 把冻结窗口折回缺口（复现 B1） | 解冻时 `streamGapLines += frozenLines` | 3/4/6 | **红**：3,4,6,10 |
| M15 恢复后新流倒掉却不改口 | 删掉 `error` 处理器里 `resumed → recovery-failed` 的降级 | 10 | **红**：仅 10 |

## 5. 评审附录 A 的探针复跑（反证：评审指出的四个 Bug 行为已消失）

把评审报告附录 A 的 5 条探针原样放进 `test/` 跑了一遍（跑完即删）：

| 探针 | 原断言（Bug 行为） | 现在 | 结论 |
|---|---|---|---|
| A1 静默豁免 | 冻结会话 0 误报、未冻结会话照报 | **✔ 绿** | 这个行为要保住，没被改动 |
| A2 缺口双报 | 解冻后 `gap = 100` | ✖ `actual 0` | 不再把冻结窗口折成缺口 |
| A3 旧 Host 翻倍 | 快照后 `gap = 6` | ✖ `actual 0` | 不翻倍、不虚报 |
| A4 冻结中重载 | `reloadStream(...) === true` 并刷新 | ✖ `actual false` | 冻结期间重载被拒绝 |
| A5 清空后复活 | 迟到快照把 `gap` 加回 `3` | ✖ `actual 0` | 清空即作废账本 |

## 6. 冻结没有客户端超时（本轮新增）

**这是最危险的那条岔路**：点「断开」→ 冻结 → 宿主因为链路断了/卡死永远不回话 → 界面永久停在「已停止刷新」，用户看不到新日志，也没人告诉他「其实没断成」。

- **超时值：`FREEZE_TIMEOUT_MS = 5000`**（`client-src/lib/model-constants.js`）。
- **依据**：宿主串口 transport 的关闭上限是 `closeTimeoutMs = 1800 ms`（`host/serial-transport.js:183`，SSH 侧 1000 ms），它保证最迟 1.8 s 会回一帧 `session/close-timeout`。客户端必须覆盖「1800 + 一次 RPC 往返 + 主线程抖动」；5 s = 2.8× 宿主上限，留出约 3.2 s 余量，够吞掉一次长重绘/GC 造成的卡顿（今天那条「主线程被占满 → DSH 判掉线」的现象就是这个量级），又短到用户不会以为界面死了。再长没有收益：3 s 的「数据流已中断」提示此刻已被冻结豁免，指望不上它兜底。

行为（全部在 `serial-log-model.js`）：

| 触发 | 行为 |
|---|---|
| 点「断开」（第一次或关闭请求还在飞时再点） | `#freezeForClose` 冻结 + `#armFreezeTimeout`；arm 先 `clear` 再 `set`，并 `unref`，所以同一会话永远只有一个定时器。再点**不重发** `serialLog/session/close` |
| 超时触发 | 解冻、状态回 `connected`（按钮仍是「断开」= 可再试一次）、提示「**断开未响应，已恢复刷新**」（i18n 中英）；**不自动重发关闭请求**；`frozenReconcile` 置 null（没重拉快照就不报任何数字，下一帧被跳过的行仍由 Host 的 `streamLines` 差额报出） |
| 冻结中收到 `state: disconnected` / `error` | 状态机正常收尾，`#clearFreezeTimeout` 清掉定时器（会话由关闭结果或 2 s 会话轮询移除） |
| 关闭结果返回（成功 / 失败）、`#removeSession`、`dispose` | 都会清定时器 |
| 定时器回调 | 两道守卫：`streamFrozen !== true` 直接返回；`state` 已是 `disconnected/error` 也返回——不许改写一个已经结束的面板，也不许谎报超时 |

### 6.1 三条新用例的实测时序

| # | 用例 | 实测 |
|---|---|---|
| 1 | 冻结后宿主永不回话 → 5 s 后自动解冻 + 提示出现 | 点击后 **5034 ms** 解冻（阈值 5000，轮询粒度 100 ms）；`closeFailure.recovery = timeout`；关闭 RPC 仍只有 **1** 次；超时后 data 帧照常追加并重绘 1 次 |
| 2 | 冻结 → 3 s 收到 `disconnected` → 正常断开、超时不触发、timer 被清 | 3000 ms 时仍冻结；`disconnected` 到达后状态收尾、`clearTimeout` 命中该定时器、`pending() = 0`；再手动叫醒该回调也不改写面板、不出现超时提示；迟到 data 帧仍被忽略 |
| 3 | 连续两次点「断开」→ 只有一个 timer 在跑 | 两次点击 armed 2 次、`pending()` 恒为 **1**（第一个已被 clear）；关闭 RPC 只发 **1** 次；超时只解冻一次、提示只有 1 条 |

### 6.2 超时用例的变异（6 处，全部变红）

| 变异 | 改动 | 期望被杀 | 实测 |
|---|---|---|---|
| N1 不设客户端超时 | 删掉 `#freezeForClose` 里的 arm | 用例 1 | **红**：1,2,3（永不 thaw / 无定时器） |
| N2 超时重置改成叠加 | arm 时不先 clear | 用例 3 | **红**：仅 3（pending 变 2） |
| N3 收到 `disconnected` 不清定时器 | 删掉 state 分支的 clear | 用例 2 | **红**：仅 2 |
| N4 超时后自动重发关闭 | 超时回调里再 `closeSession` | 用例 1 | **红**：1,3（关闭 RPC 变 2 次） |
| N5 超时冒充「已恢复刷新」 | `recovery: 'timeout'` → `'resumed'` | 用例 1 | **红**：1,3（提示文案错） |
| N6 结局已到还照样改写 | 删掉「state 已是 disconnected/error 就返回」守卫 | 用例 2 | **红**：仅 2 |

## 7. 关于为 F5 改的 3 条既有用例断言（逐条交代）

三条改动都只换「状态与提示的落点」，没有删掉任何原有的保护性断言；`state` 的改动正是评审 F5 点名的修复（否则关闭失败后主按钮变「连接」，用户点它等于再发一次关闭）。

| # | 用例 | 旧断言 | 新断言 | 为什么不得不改 | 原语义是否被削弱 |
|---|---|---|---|---|---|
| 1 | `test/client.test.mjs`「closing an SSH tab closes the SSH session and a failed close keeps the tab」 | `state === 'error'`；`error.code === 'session/close-failed'` | `state === 'connected'`；`closeFailure.code === 'session/close-failed'` | 关闭失败说明会话还活着，标成 `error` 会把主按钮变回「连接」，点它走 `retrySession` 再发一次关闭；改回 `connected` 后按钮就是「断开」（= 重试关闭）。失败原因仍在 `closeFailure` 上 | 否：本用例后续仍断言 `tabs` 含 `ssh-1`（**tab 不消失**）、再点 close-tab 后 `ssh-1` 被移除（**重试真的关掉**） |
| 2 | `test/client.test.mjs`「a failed tab close keeps the tab and session and surfaces localized close diagnostics」 | `state === 'error'`；`error.code`；`dsl-pane-error` 横幅含「无法关闭会话」+「port is still busy」 | `state === 'connected'`；`error === null`；`closeFailure.code`；诊断改从 `dsl-presence-close-failed` 断言，仍必须含「断开失败」+「port is still busy」 | 同一 F5 语义。`dsl-pane-error` 的视觉语义是「连接错误」，而会话其实还连着，继续挂着会与「已恢复刷新」自相矛盾；Host 原话（`port is still busy`）改由 close-failure 提示承载，信息没丢 | 否：`close-tab` 按钮仍在、`dsl-term-tab` 仍 2 个（**tab 不消失**）、第二次点击后 `s1` 被移除且 `activeSessionId` 变 `s2`（**重试真的关掉**）。**订正**：这条用例本身没有任何 `lines` 断言，「日志不丢」由第 3 条（`serial-log.test.mjs` 的 `lines.length === 1`）承担——此处之前写多了 |
| 3 | `test/serial-log.test.mjs`「close failures keep logs and the session while retry closes and reopens the port」 | `state === 'error'`；`dsl-pane-error` 1 个；日志 1 行；面板文本含 Host 原话 | `state === 'connected'`；`closeFailure.code`；日志仍 1 行；面板文本含 Host 原话（来自 close-failure 提示）；`dsl-presence-close-failed` 1 个 | 同上；错误横幅改成 close-failure 提示，状态回到可重试断开 | 否：`lines.length === 1`（**日志不丢**）、`retrySession` 仍返回 `ok`、`closeAttempts === 2`（**重试真的关掉/重开**） |

## 8. 定向确认未闭环的两条：Q1（守卫认错结局）与 Q2（迟到结局提示残留）

### 8.1 Q1 · 守卫只认「真正的结局」

旧守卫 `if (record.state === 'disconnected' || record.state === 'error') return;` 把「**日志流自己出错**」也当成结局：冻结期间 socket 报错会把 `state` 写成 `error`（`serial-log-model.js` 的 socket error 处理器），于是 5 s 兜底被挡掉——`frozen` 仍是 true，不解冻、不提示、没有出口，点卡片按钮走 `retrySession` 会一直等那个挂起的关闭 promise。**这正是本轮超时要救的锁死，换了个入口。**

新判据（`#thawAfterFreezeTimeout`）：

```js
// 只认真正的结局：关闭 RPC 已有结果，或宿主回了 disconnected 状态帧。
if (record.closeOutcome !== null || record.state === 'disconnected') return;
```

- `closeOutcome` 是新增的记录字段，**只由关闭 RPC 的结果写**（`'closed'` / `'failed'`），每次冻结归零；
- `state` 帧分支里**只有 `disconnected` 才清定时器**（原来连 `error` 也清，同样会把「流错误」当结局）；
- 解冻时若 `socket === null`，**保留 `record.error`**（不再无条件清空），否则会出现「状态是 error 却说不出原因」；
- 超时后的结局只会是：socket 还在 → `connected`（恢复接收）；socket 没了 → 停在 `error` 且错误原因仍在。两种都会挂一条「断开未响应，已恢复刷新」。

实测（拦截 5 s 定时器，确定性）：

| 步骤 | 观测 |
|---|---|
| 冻结 → 给流 `emit('error')` | `state = error`、`frozen = true`、`error.code = serialLog/stream-error`、**定时器没被当成结局清掉**（`cleared=false`） |
| 叫醒 5 s 兜底 | `frozen = false`、`closeFailure.recovery = timeout`、`state = error`、`error.code` 仍是 `serialLog/stream-error` |
| 面板 | 冻结提示 0 条、「断开未响应，已恢复刷新」1 条、`dsl-pane-error` 1 条（原话与 code 都在） |

真墙钟对照（`socket error` 后不拦定时器）：**5030 ms** 解冻；这一次结果是 `state=connected`/`error=null`——因为 2 s 会话轮询在超时前把流重开了一条（`#adopt` 里 `socket === null` 就 `#openSocket`），所以「socket 仍然为 null」是那条路径在真实环境里较难碰到的一面；两种结果都实测记录在案。

### 8.2 Q2 · 迟到结局要撤掉「未响应」提示

`disconnected` 状态帧到达时（`state` 分支）：清定时器，并且**若当前提示是 `recovery: 'timeout'` 就撤掉**（`closeFailure = null`），只留真实结局。

实测（拦截器，5001 ms 边界）：先超时（提示 1 条）→ `disconnected` 到达 → `closeFailure = null`、面板「断开未响应」**0 条**、`state = disconnected`。真墙钟对照：超时 **5039 ms** 后补 `disconnected`，`noticeBeforeLate = 1 → noticeAfterLate = 0`、`closeFailureAfterLate = null`。

### 8.3 两条新用例与变异（全红）

| # | 用例 | 断言要点 |
|---|---|---|
| 18 | 冻结超时不被「日志流自己出错」挡掉：socket error 后 5 s 照样解冻并提示 | 流错误不是结局（定时器未被清）、5 s 后解冻、`recovery=timeout`、`state` 与 `error.code` 保留、冻结提示撤掉、超时提示与错误横幅并存 |
| 19 | 超时之后迟到的 disconnected：撤掉「未响应」提示，只留真实结局 | 超时提示 1 条 → `disconnected` 后 `closeFailure=null`、提示 0 条、`state=disconnected` |

| 变异 | 改动 | 期望被杀 | 实测 |
|---|---|---|---|
| QM1 守卫退回认 `state === 'error'` | 加回 `|| record.state === 'error'` | 18 | **红**：仅 18（评审的定点变异正是这一处——改前 17 条全绿也抓不到） |
| QM2 迟到结局不撤提示 | 删掉 `recovery === 'timeout'` 的清理 | 19 | **红**：仅 19 |
| QM3 解冻时无条件清错误原因 | 恢复 `record.error = null` | 18 | **红**：仅 18 |

## 9. 回归与构建

| 项 | 基线 `7d5d57f` | 上一轮返修 | 本次 |
|---|---|---|---|
| `npm test` | 791 / 788 pass / 3 fail | 798 / 795 / 3 | **810 / 807 / 3** |
| 新增用例 | — | 7 | **19**（`disconnect-freeze` 文件内） |
| 定点变异 | — | 15 | **24**（15 + 超时 6 + Q1/Q2 3） |
| 失败项 | `architecture: …`、`locale metadata …`、`docs/DETAIL.md …` | 同名 3 条 | **同名 3 条** |

- 连跑 2 次 `npm test` 均为 810/807/3，失败项同名（均为该工作树缺 `docs/DETAIL.md` 的既有失败）。
- `node scripts/build-client.mjs` → `already up to date`；`client.js` 与 `client-src/**` 一致（`client-src-drift` 绿）。
- **改动了 3 条既有用例的断言**（评审 F5 要求的状态语义，不是放宽），逐条说明见 §7；原有保护性断言全部保留（其中第 2 条没有日志断言，已在 §7 订正）。

## 10. 未覆盖项 / 已知边界

1. **无真机**：`session/close-timeout`、宿主不回话、开流失败都是路由模拟；真实驱动的关闭耗时未验。
2. **超时只解冻，不重试关闭**（按要求）：超时后关闭请求仍挂在宿主侧，用户要再点一次「断开」。重复点击只会重置等待窗口，不会重发请求（避免把宿主还没处理完的关闭叠一次）。
3. **`disconnected` 到达后不清冻结**：状态机收尾 + 定时器清掉 + 「未响应」提示撤掉，但 `streamFrozen` 要等关闭结果或 2 s 会话轮询移除记录才结束。这样「已断开」之后不会再有迟到行被追加；代价是这个极短窗口里面板仍显示冻结提示。
4. **`state: error` 帧不再清定时器**（Q1 之后）：这类帧可能来自设备/流本身的错误，不等于关闭结局；真结局由关闭 RPC（`closeOutcome`）或 `disconnected` 帧给出。代价是这类场景会照常等到 5 s 兜底（真结局通常几 ms 内就到，清定时器由 RPC 分支完成）。
5. **`socket === null` 时保留错误原因**：超时解冻后状态停在 `error` 且 `record.error` 不清；真墙钟下 2 s 会话轮询常会先重开一条流，那时结果是 `connected`/`error=null`（两种都已实测记录）。
6. **快照预算裁剪**：路径一里第二次判据用「快照行数 ≥ 冻结窗口行数」近似「窗口（缓冲最新一段）被补回」。真实 Host 的面板快照有行数/字节预算，极端情况下快照行数够、但窗口被别的行占了——这种情形仍会判「补齐」。之所以接受：若真有溢出，Host 的 `droppedLines` 会变大，会走路径二。
7. **冻结期间 Host 主动推 `snapshot`**：仍会被接受（当前 Host 只在订阅/新连接时发快照，冻结期不可能发生；冻结期重载已被禁用）。
8. **「不再重绘」的证据是订阅者通知计数**，未做浏览器像素级验证。
9. **SSH 面板**：冻结与超时在模型层与卡片文案同样生效，但 `terminal-view.js` 的提示只挂在串口日志面板。
10. `locale/*.json` 与 `docs/DETAIL.md` 的基线既有失败未触碰。

