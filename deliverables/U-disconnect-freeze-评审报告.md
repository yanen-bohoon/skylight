# 点「断开」后立即冻结刷新 · 评审报告

| 项 | 值 |
|---|---|
| 评审对象 | `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/disconnect-freeze` |
| 基线 | `7d5d57f`（main）；改动未提交：7 个已修改文件 + 1 个未跟踪新用例文件 |
| 评审人 | 苟德拜（只审不改） |
| 环境 | Windows x64，Node `v24.15.0`，`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`） |
| 独立核实方式 | 真 `client.js` + `test/client-harness.mjs`（假 React / 假 socket）驱动真模型；不碰真机、不关桌面端 |
| **结论** | **退回**：**阻断 1 条**（缺口折回语义错，用户可见的错误信息）、**必修 6 条**、建议 7 条 |

一句话：语义（点下去就冻结、会话级、同 tick 生效、失败当场解冻并重拉）**实现正确且实测复现**；**错在「冻结窗口的行要折进缺口」这一条口径**——重拉快照本来就会把这段行补回来，客户端却同时报「已丢弃 N 行」，还和背压卡「重载会话会补齐」的文案相互打脸。

---

## 1. 实跑数字（全部为本机复现，不是转述自测记录）

| 项 | 实测 | 开发自述 | 一致性 |
|---|---|---|---|
| 点击到冻结（5 次独立面板，200 行缓冲） | `0.203 / 0.165 / 0.432 / 0.278 / 0.225 ms`，中位 **0.225 ms** | 0.208–0.398，中位 0.224 | ✅ 复现 |
| 冻结是否同一同步块生效 | 同步返回前 `streamFrozen=true`；同一 tick 的 `data` 帧被挡，`lines` 不变，订阅计数只 +1 | 同 | ✅ |
| 冻结期间 51 帧 `data` | `frozenFrames=51`、`frozenLines=51`、日志 2 行不动、重绘 +1（来自随后一帧 `state`） | 同 | ✅ |
| `npm test`（当前工作树） | **798 / 795 pass / 3 fail** | 798/795/3 | ✅ |
| `npm test`（基线 `7d5d57f` 归档树） | **791 / 787 pass / 4 fail**，其中 3 条同名，第 4 条是「归档树没有 `.git`」的伪失败（`git check-attr` 退出码 129） | 791/788/3 | ✅ 实质一致 |
| `node scripts/build-client.mjs` | `client.js generated regions already up to date`，`client.js` 无 diff | 同 | ✅ |
| 变异（自测 6 组 + 我补 3 组） | **9/9 全红**，还原后源码与 `client.js` 哈希逐一回到基准 | 6/6 全红 | ✅（见 §4） |
| 与「数据流已中断 N 秒」判据冲突 | **冻结会话 0 次误报**；同场未冻结会话 3.019 s 照常报 | — | ✅ 结论见 §2.2 |
| 缺口序列「100 → 快照 → 再丢 50」 | 显示 **150**（算术自洽），但快照同时把 100 行**已补回日志区** | 15 → 15 | ⚠️ 数字对、口径错（见 §2.3） |

---

## 2. 必须核的 8 点，逐条结论

### 2.1 冻结时序与范围 —— ✅ 通过

- **同一微任务/同步块内完成**：`serial-log-model.js:2060-2071` 先置 `state='disconnecting'`，紧接着同步置 `streamFrozen=true`（`:2064`）并 `#publish()`；之后才在 `:2072` 起的异步 IIFE 里 `await` 关闭请求。实探针：`closeSession('s1')` 同步返回后，同一同步块里紧接着发 `data` 帧，`lines` 不增长、`streamFrozen` 已为 `true`、订阅计数只 +1。
- **冻结键是会话记录**（`record.streamFrozen`），不是模块级开关：两会话交叉实测 —— s1 冻结后同一进程里 s2 照收 100 帧/5 帧，s1 面板 1 条冻结提示、s2 面板 0 条；变异 M5（把单记录置位改成遍历 `#sessions`）会让用例 6 变红。
- **切标签**：`activateSession` 只改 `#activeSessionId`/`#recomputeSplit`，冻结标记留在记录上；探针切到 s2 再切回 s1，提示与停帧都保持。
- **清空日志**：`clear()`（`:3451-3469`）会清 `lines` 与 `streamGapLines`，但**不动** `streamFrozen`（继续冻结）与 `frozenCarryLines`（见 §3 F4）。
- **重订阅**：`reloadStream()`（`:491-504`）**不清** `streamFrozen`，但新连接快照**不在** `FROZEN_FRAME_TYPES` 里，所以冻结期间手动重载会让日志整段换新并重绘（见 §3 F3）。

### 2.2 与「数据流已中断 N 秒」判据的冲突 —— ⚠️ 不误报，但豁免只有一道防线

**结论：不会出现「一冻结就误报中断」。** 实测两种场景均为 0 次：

| 场景 | 构造 | 结果 |
|---|---|---|
| 宿主迟迟不回、一帧不来 | 挂起的 `session/close`，冻结后静默 3.4 s | `streamSilentMs=0`，无中断提示；同场未冻结的 s2 `streamSilentMs=3019` 且有中断提示（判据没被整体关掉） |
| 冻结中再来一帧 `state:connected`（宿主还没处理关闭） | 冻结后推 `{type:'state',state:'connected'}`，再静默 3.4 s | `state=connected`、`streamFrozen=true`、`streamSilentMs=0`、无中断提示 |

原因有两层，缺一不可：

1. `closeSession` 把 `streamSilentMs` 归零（`:2069`），冻结期间没有任何 `#publish`；
2. `#startPresenceTicker` 直接跳过冻结记录（`:531-532` `if (record.streamFrozen === true) continue;`），所以静默秒数根本不涨。

**第 2 层是唯一防线**：`#streamSilentMs` 的前置条件是 `state==='connected' && socket!==null`（`:548-556`）。只要宿主在冻结窗口里推了一帧 `state:connected`（例如它还没处理关闭），第 1 层立刻失效，只剩 ticker 跳过在挡。**反证已做**：变异 M9 把 `:532` 改成 `false && ...`，同一探针立刻变红（中断提示出现，3.45 s）——这也说明**当前 7 条新用例没有任何一条守着这条防线**（见 §3 F6）。

附带发现（不是误报，但要知道）：冻结会话在宿主不回话时**永久停在「正在断开…（已停止刷新）」**，重复点击共享同一 promise（`#closing` 复用，`:2057`），socket 计数始终 1 次，没有客户端超时。唯一出口是 2 s 会话轮询把该会话从 Host 列表里摘掉（`#reconcileSessions`）；而这次轮询还会把 `state` 从 `disconnecting` 改回 `connected`（`:1015-1017`），于是按钮标签又从「已停止刷新」变回「断开」，用户会反复点（见 §3 F1/F5）。

### 2.3 缺口折回的正确性 —— ❌ 阻断（算术对，口径错）

任务要求的序列实测（`A2`）：冻结期间 10 帧 × 10 行 = **100 行**被拒 → 关闭失败解冻（`gap=100`）→ 重拉快照（含这 100 行，`streamLines=100`）→ 快照后 **`lines=100`、`gap=100`** → 再按背压丢 50 行（`seq=3, streamLines=165, 本帧 15 → 165-100-15=50`）→ **最终 `lines=115`、`gap=150`**。数字和任务预期（100+50=150）一致，**不复位、不静默清零**这一条成立。

但口径是错的，三条独立证据：

1. **双报**：重拉快照 = Host 整段环形缓冲（`host/serial-session.js:1423-1437` `#snapshotFrame` 用 `this.#buffer.snapshot()` 的 `lines`），冻结窗口那 100 行**就在缓冲里最新的位置**。客户端在 `:1175` 用快照整段替换 `record.lines`，所以这 100 行**已经显示在日志区了**；同一时刻 `:1182-1185` 又把这 100 行加进 `streamGapLines`，界面同时出现「这 100 行」和「数据不连续：已丢弃 100 行」。实测 `lines=100 且 gap=100` 同屏。
2. **旧 Host 翻倍**：`#trackStreamAccounting` 在帧上没有 `streamSeq/streamLines` 时**提前 return**（`:1343`），于是快照分支**没有**把缺口清零，`:1182-1185` 的 carry 就叠在解冻时 `:2115` 已经加过的那一份上 —— 实测 3 行 → **6 行**（`A3`），提示语从「已丢弃 3 行」变成「已丢弃 6 行」。
3. **第一次重载清不掉**：`A3` 里第二次（带 `streamSeq` 的）快照才把缺口归零。这与既有文案 `streamGapBody`「重新加载会话会用新快照补齐缓冲区里仍然保留的行」（`i18n.js:169`/`603`）以及 `streamGapAction`「重新加载会话」直接冲突：用户照提示点一次，缺口还在。

**建议（择一，需 owner 定口径）**：

- 简单做法：**删掉 carry**（`:1182-1185` 与 `:2114-2115`）。冻结窗口的行由重拉快照补回，本来就没有丢；真正丢了行的情况由 `droppedLines` 与 `#trackStreamAccounting` 自己报。
- 若坚持「冻结窗口必须可见」：那就不该复用「已丢弃 N 行」这条背压卡（它声称不可恢复），而要新文案（如「本面板冻结期间未显示 N 行，已由快照补回」），并且必须在快照里把这 N 行**排除**掉才算数——当前协议拿不到这个信息，做不到。

### 2.4 失败回退的完整性 —— ✅ 同路径，⚠️ 语义与既有状态机拧着

- **解冻与重拉在同一处**：两条失败分支（`result.ok===false` 与 `throw`）都只调 `#resumeAfterCloseFailure`（`:2089`、`:2095`），该函数里 `streamFrozen=false`、`closeFailure` 落地、折回、`reloadStream()` 顺序执行（`:2111-2119`）。**不存在「解冻了没重拉」或「重拉了没解冻」**（要造成其中一种，只能像变异 M8 那样手改）。`reloadStream` 会 `#closeSocket` + `#openSocket`，实测 socket 1→2，恰好一次；失败原因 `closeFailure.code` 也在。
- **`disconnecting` 复位**：复位到 `state='error'` 并有可重试错误面板，按钮 `disabled=false`（实测卡上按钮文案「连接」）。
- ⚠️ **但快照帧不带 `state`**（`host/serial-session.js:1428-1437` 只有 `id/path/baudRate`），所以「重拉快照 + 会话其实还活着」之后客户端状态**仍停在 `error`、按钮仍是「连接」**，普通用户点「连接」走的是 `retrySession` → 又发一次 `serialLog/session/close`（`:2207-2208`）。要等宿主再推一帧 `state:connected` 才回到「断开」（实测：推了才变）。这条在基线上也存在，但本次「已恢复刷新」的提示让矛盾更显眼。
- ⚠️ **重开流失败会掐死唯一活着的流**：`reloadStream` 先关旧 socket 再开新 socket。实测让 `openWebSocket` 抛错：旧的（本来还在出数据）被 `closed=true`，新的没起来（`socketOpen=false`），界面却仍显示「断开失败，已恢复刷新」，而且因为 `socket===null`，`#streamSilentMs` 返回 0，连「数据流已中断」都不会报 —— 用户面对一个既没流也没告警的面板（见 §3 F2）。基线在同样场景下旧 socket 仍在收数据。

### 2.5 被冻结的帧种类是否合理 —— ✅ 可接受（两处需说明）

| 帧 | 冻结期处置 | 结论 |
|---|---|---|
| `data` | 只计数（按 `frame.lines.length` 计行） | 合理，正是本任务的目标 |
| `stats` | 只计数，速率数字停在最后一帧 | 合理（冻结本来就该冻画面）；建议文案顺带说明「速率也是最后一帧」 |
| `dropped` | 只计数，不更新 `droppedLines` | 可接受：下一次快照的 `frame.droppedLines` 会把 Host 累计值带回来，不丢账 |
| `event` | 只计数（按 1 行下限）+ 不显示 | **当前 Host 根本不发 `event` 帧**：`host/` 里唯一的 `type:'event'` 只在 `test/intermittent-device.test.mjs:311` 用来模拟；`appendWorkflowEvent` 走的是 `#appendLines`→`data`（`host/serial-session.js:392-403`）。所以这条是**死代码防御**，「护栏提示会错过」这一风险目前不成立；但注释应当点明这一点，否则下一个人会以为它在生产里跑 |
| `error` | **照收** | 状态确实落地（实测冻结中 `device/ambiguous` → `state='ambiguous'`），**但用户看不到原因**：`terminal-view.js:486-517` 的冻结提示直接 `return`，把 `dsl-presence-ambiguous`/`waiting-device` 连同「刷新端口」按钮一起顶掉；`dsl-pane-error` 的文案来自 `code→i18n` 表，Host 的原话不进界面（实测面板里既没有告警文本也没有歧义提示）。可作为「冻结只能几百 ms」来接受，**但宿主不回话时冻结是无限期的**，此时把需要用户处置的状态藏起来不行（见 §3 F1） |

### 2.6 测试质量 —— ⚠️ 变异全红，但 3 处覆盖是空的/人造的

- **变异 9/9 全红**（§4），自测的 6 组复现结论与自述一致（唯一差异：自述 M3 红 3/4/7，我按其描述重放为「把调用换成 `#publish()`」时也是 3/4/7；我先前那版「把回退函数体缩成 publish」只有 3/4 红，差别在 `closeFailure` 是否还落地，属变异强度差异，不影响结论）。
- **用例 6 的一半断言是空跑**：`test/disconnect-freeze.test.mjs:280` 用 `byClass(paneOf(tree,'s2'), ...)`，但 s2 不是活动面板时**根本不会渲染**，`paneOf` 返回 `undefined`，`findAll(undefined)` 返回 `[]`，`.length===0` 恒真。实证：探针在同一现场判断「切到 s2 前 s2 面板是否存在 = false」，切过去后才 true。修法：先 `activateSession('s2')` 再断言。
- **用例 3/4 用的人造快照恰好掩盖了阻断 1**：它们推的快照只含 1–2 行、不含冻结窗口那几行，所以「行已补回仍报缺口」这个矛盾在用例里看不见。真实 Host 的快照是整段缓冲（`host/serial-session.js:1423-1437`）。
- **缺守门用例**：静默豁免（ticker 跳过）没有用例；旧 Host（无 `streamSeq`）路径没有用例；`clear()` 之后的迟到快照没有用例。

### 2.7 全量回归 —— ✅ 通过

- 当前：**798 / 795 / 3**，失败项 = `architecture: the documented L0 list matches the real core`、`locale metadata is complete...`、`docs/DETAIL.md exists...`，全部是 `docs/ARCHITECTURE.md`/`docs/DETAIL.md` 不存在导致的 `ENOENT`/断言；`7d5d57f` 的 `docs/` 里也只有两张 png，属基线既缺。
- 基线归档树跑出 791 / 787 / **4**：第 4 条是 `每个被跟踪文本文件都被钉住`，失败原因 `git check-attr 退出码 129`（归档树没有 `.git`），是我这次取基线的伪失败，不是基线真实失败。扣掉它即 791/788/3，与自述一致。
- `node scripts/build-client.mjs` → `already up to date`；`client.js` 哈希与基准逐一相符（§6）。

### 2.8 四条铁律 —— ⚠️ 两条挨边

- **改动最小**：`host/` 零改动、无 RPC/WS 变更、未改 `#trackStreamAccounting` 一行；新增字段 5 个、UI 两处提示、i18n 4 key、CSS 2 组。可接受。唯一形式缺陷：`serial-log-model.js:63-70` 把「帧类型集合」的注释插在**类级说明块**与原 `normalizeGuardSnapshot` 之间，并把后者的签名与首句压成一行（`function normalizeGuardSnapshot(value) {  const source = ...`）——原函数因此失去与类注释的视觉分隔，注释归属也错位（类注释现在看起来在解释那个 `const`）。这不是逻辑问题，但正是「注释只讲为什么」被反着用的地方，改回原位即可。
- **注释只讲为什么**：绝大多数新注释都在讲原因（好）。`:2061-2063`、`:531`、`session-view.js:87` 都在讲为什么 ✓。
- **契约不变量**：无既有字段语义变更 ✓；新字段是纯新增 ✓。两处不齐：`lib/snapshots.js:20-36` 的 `EMPTY_SERIAL_SNAPSHOT` 没有同步新字段（相邻的 `streamGapLines/streamSilentMs/streamStateStale` 都在），`frozenFrames/frozenLines` 进了 view（`session-view.js:89-90`）却**没有任何界面消费者**（只有用例读）——等于把测试专用字段写进公开快照契约。
- **文案进 i18n**：4 个 key 中英齐全（`i18n.js:58-61` / `493-496`），改动里没有硬编码中文进 UI 代码 ✓；CSS 用的 `--dsl-danger-soft` 在 `panel-css.js:30` 有定义 ✓。

---

## 3. 问题清单

### 阻断（必须改完再合）

**B1 · 缺口折回把「已补回的行」报成「已丢弃」**
`serial-log-model.js:1180-1185`（快照后折回）、`:2111-2119`（失败时先加一次 + `frozenCarryLines`）。
证据：`A2` —— 重拉快照后 `lines=100`（这 100 行已经显示）同时 `gap=100`；`A3` —— 旧 Host（快照无 `streamSeq`）路径下 `3 → 6` 翻倍；`A3` 第二次重载才清零，与 `i18n.js:169`/`603`「重载会补齐」冲突。
影响：用户在同一屏里看到「这段行」和「这段行已丢弃」，并在重载后仍然看到「已丢弃 N 行」。
修法：建议删除 carry（`:1182-1185`、`:2114-2115`），冻结窗口的行由重拉快照恢复；如果产品坚持要留痕，则必须换文案（不能复用背压卡的「已丢弃/不可恢复」口径），且不能在两处各加一次。

### 必修（同轮改掉，或明确记录为已知取舍）

**F1 · 冻结提示整体替换 presence，把需要处置的状态藏起来**
`terminal-view.js:486-517`（`closeFailure` / `streamFrozen` 两个分支都 `return`，早于 `waiting-device`/`ambiguous`/`reconnecting`/`restored`）。
证据：冻结中推 `error{code:'device/ambiguous'}` → 状态落地 `state=ambiguous`，但面板里既无 `dsl-presence-ambiguous` 也无 Host 原话；宿主不回话时冻结无限期，歧义/离线/重连提示与「刷新端口」按钮会一直缺席。
建议：冻结做成**附加一行**而不是替换 presence；或冻结只在 `state ∈ {connected, disconnecting}` 时显示，其余状态让既有提示优先。

**F2 · 重开流失败会掐死唯一活着的流，提示还说「已恢复刷新」**
`serial-log-model.js:2118`（`reloadStream` 内先 `#closeSocket` 再 `#openSocket`，`:499-503`）。
证据：探针 —— 旧 socket `closed=true`、新 socket 没起来（`socketOpen=false`）、提示仍是「断开失败，已恢复刷新」，且 `socket===null` 让 `#streamSilentMs` 恒为 0，连「中断」都不报。
建议：先开新流、成功后再关旧流；或开流失败时回退到旧 socket，并把提示换成「刷新未恢复（{code}）」。

**F3 · 冻结期间「重新加载会话」绕过冻结**
`reloadStream` 不清 `streamFrozen`、`snapshot` 不在冻结集合（`:68`、`:1116`）。
证据：探针 —— 冻结中点重载，快照被接受，`lines` 2→3 并重绘 2 次，冻结提示仍在。
建议：冻结期间禁用该按钮（`terminal-view.js:415-421`），或在 `reloadStream` 里先明确解冻（并给出提示）。

**F4 · `clear()` 不清 `frozenCarryLines`，用户已确认的缺口被迟到快照复活**
`:3451-3469` 只清 `streamGapLines`。
证据：`A5` —— 清空后 `gap=0`，迟到快照到达后 `gap=3` 又出现。
建议：`clear()` 一并 `record.frozenCarryLines = 0`。

**F5 · 关闭失败后状态停在 `error`、主按钮是「连接」，点它等于再发一次关闭**
`:2087-2090` + `host/serial-session.js:1428-1437`（快照无 `state`）+ `:2149-2151`。
证据：探针 —— 快照后 `state=error`、`error=null`、按钮「连接」；推 `state:connected` 才回到「断开」。
建议：失败回退后主动向 Host 拉一次当前会话（`refreshSessions`/`getCurrentSession`）或由 Host 在快照里带 `state`（**这会改契约，需 owner 批**）；至少文案不要承诺「会话仍在连接中」这种客户端其实不知道的事。

**F6 · 静默判据的冻结豁免没有用例守门**
`serial-log-model.js:531-532` 是唯一防线（§2.2）。
建议：补一条「冻结 + `state:connected` + 静默 3.4 s → 无中断提示」的用例（M9 就是它的反证：删掉 `:532` 立刻红）。

### 建议（不挡合，但记下来）

- **S1** `test/disconnect-freeze.test.mjs:280` 的 s2 断言空跑，先 `activateSession('s2')`（§2.6）。
- **S2** 用例 3/4 的快照应包含冻结窗口那些行（真实 Host 行为），否则永远测不到 B1。
- **S3** `serial-log-model.js:63-70`：把注释放回 `normalizeGuardSnapshot` 之上，恢复 `function normalizeGuardSnapshot(value) {` 的换行（§2.8）。
- **S4** `frozenFrames/frozenLines`（`session-view.js:89-90`）无界面消费者；要么显示，要么不进 view 契约。
- **S5** `lib/snapshots.js:20-36` 的 `EMPTY_SERIAL_SNAPSHOT` 未同步新字段。
- **S6** `:1121` 的「event 一帧按 1 行下限」在当前 Host 下不可达（`host/` 无 `event` 帧生产者），注释应说明「防御性分支」，免得后人以为在生产里跑。
- **S7** 冻结期间速率（`bytesPerSecond/linesPerSecond`）停在最后一帧，属预期，但提示语可补一句，免得被当成卡死。

---

## 4. 变异表（9 组，全红；每组后源码与 `client.js` 都还原并核对哈希）

| 变异 | 改动点 | 期望被杀 | 实测（红掉的用例） |
|---|---|---|---|
| M1 冻结判断失效 | `:1116` 前面加 `false &&` | 用例 1 | **红**：1、2、3、4、6 |
| M2 `state` 也冻 | `:68` 集合加 `'state'` | 用例 2 | **红**：1、2 |
| M3 失败不回退（`#publish()` 顶替两次调用） | `:2089/:2095` | 用例 3 | **红**：3、4、7（与自述一致） |
| M3′ 回退体缩成「只记原因 + publish」 | `#resumeAfterCloseFailure` 体 | — | 红：3、4（`closeFailure` 仍落地，故 7 不红） |
| M4 快照不折回缺口 | `:1182` 加 `false &&` | 用例 4 | **红**：仅 4 |
| M5 冻结全局化 | `:2064` 改成遍历所有会话 | 用例 6 | **红**：仅 6 |
| M6 删英文 key | `i18n.js:493` | 用例 7 | **红**：仅 7 |
| **M7（我补）冻结时仍处理 `data`** | `:68` 集合去掉 `'data'` | 让用例 1 红 | **红**：1、2、3、4、6 |
| **M8（我补）重拉快照但不折回缺口** | 解冻保留 `reloadStream`，删两处 carry | 让缺口用例红 | **红**：3、4 |
| **M9（我补）ticker 不豁免冻结会话** | `:532` 加 `false &&` | 反证 §2.2 | **红**：探针「冻结 + `state:connected` + 静默」 |

每组跑完都 `node scripts/build-client.mjs` 重建、还原、再重建，`serial-log-model.js` = `c2ad54e…`、`i18n.js` = `fac3825…`、`client.js` = `fdbcc93…`（`git hash-object`）逐一复核通过。

---

## 5. 边界与未覆盖

1. **无真机**：`session/close-timeout` 与「宿主不回话」都是路由模拟出的时序；真实串口驱动的关闭耗时、驱动卡死时的真实 WS 行为未验。
2. **未做像素级/绘制次数验证**：界面「不再重绘」的证据是订阅者通知计数（每次 `#publish` 即一次面板重绘请求）。
3. **SSH 会话**：模型层冻结同样生效、卡片文案也切 `disconnectingFrozen`，但 `terminal-view.js` 的两条新提示只挂在串口日志面板（SSH 的 xterm 面板没有对应提示）；本次未对 SSH 面板做面板级断言。
4. **未在浏览器里跑**：真 DOM 行为（`aria-live` 播报、CSS `color-mix` 回退）未验。
5. **`locale/*.json` 与 `docs/DETAIL.md` 的基线既有失败**未触碰。

---

## 6. 边界遵守与基准哈希

- **未改任何产品代码**。所有临时改动（9+1 组变异、11 条探针、构建重跑）已全部还原：`git status` 只剩被审的 7 个已修改文件 + 1 个未跟踪新用例文件。
- 评审结束状态与评审开始状态哈希完全一致（两次独立取样，`sha256` 与 `git hash-object` 都相同）：

| 文件 | `git hash-object` | `sha256` |
|---|---|---|
| `client-src/model/serial-log-model.js` | `c2ad54e2092da7baf6ef868a148a3afe7863cdbf` | `d989384d8519dbac4c5806aa80665af041eb0891712ca51b42c1c78abe27a690` |
| `client-src/model/session-view.js` | `b5bd8855c5d3b461edc343c2b6bec8b2599b7338` | `9796ebd856f779bf01a4bd18f32718b90bfdd3e63ca3acd359a8ea238f7eba95` |
| `client-src/ui/terminal-view.js` | `a79624f7c9f2e2655a4c47b89b0268c7227be31e` | `a230c38c83a8538dcf408674d1aa835d2cddc43e0c50b53441fa98b0451ab083` |
| `client-src/ui/cards.js` | `f4b6642bfd3c6a7dae102c956094241cc7cbde23` | `1e855a4a0c6a0f2f0a2fa75788f9ed2d25d7c40267ddc651047dd0a4b1923796` |
| `client-src/lib/i18n.js` | `fac3825ec1dddb3af203972cca21e22f196a9ee7` | `5538c3c7b0e1cc13daf708e2596c0a8b20f87b62295ab01dbc249fba0375fcc4` |
| `client-src/lib/panel-css.js` | `046a0537bf7765359b90d873b39887ab90d028af` | `0f4599a606865db3184425ae5db844f8f30bf15b7f3d1de589a364df55fb7f80` |
| `client.js` | `fdbcc936f111ece450993a008f4606827758cbf1` | `967ef75cd56b49a9307b25df17d48d4a35b4b9e60d5c4618b9cb0bc39ec65a31` |
| `test/disconnect-freeze.test.mjs`（未跟踪） | `5b3bb40f26c0b34bf0441240ce98fd007e6ce4a8` | `b9d3656cc0106560963cb8b2f486ef9dedac771dd8b8002afd337074c1294b18` |

- **已删除的临时文件（留痕，便于复核我做过什么）**：
  - `test/review-probe.mjs` — `sha256 48eecc0f…aeddbd`、`git hash-object a75382e512c8d34d559263979f96a1c5b23493b6`（11 条探针）
  - `.review-mutate.ps1` — `sha256 b79f74e2…41b7d`、`git hash-object 7458e52a1adffc18cf1327dc9c41d9673fad7c12`（变异矩阵）
  - `.review-mutation-summary.txt`、`.review-*.log`（跑动日志）
  - 基线归档树 `.review-baseline/`（`git archive 7d5d57f` 导出 + `node_modules` 目录联接，已删除；`git worktree` 因 `.git` 不在本工作区被沙箱拒绝，未使用）

---

## 附录 A：探针脚本（已实跑通过，5/5 绿；可原样放进 `test/` 复跑）

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  boot, byClass, makeRouter, prepare, renderPanel, sessionById, sessionList,
} from './client-harness.mjs';

const line = (text, hostTime = 1) => ({ text, hostTime });
const tick = () => new Promise((resolve) => { setTimeout(resolve, 0); });
const sleep = ms => new Promise((resolve) => { setTimeout(resolve, ms); });
const socketOf = (booted, id = 's1') => booted.sockets.filter(item => item.path.includes(`sessionId=${id}`)).at(-1);
const emit = (booted, frame, id = 's1') => socketOf(booted, id).message(frame);
const paneOf = (tree, id = 's1') => byClass(tree, 'dsl-pane').find(node => node.props['data-dsl-pane'] === id);
const router = (closeResult, names = ['s1']) => makeRouter({
  'serialLog/session/list': { ok: true, value: { sessions: sessionList(names) } },
  'serialLog/session/close': typeof closeResult === 'function' ? closeResult : () => closeResult,
});
const closeTimeout = () => router({ ok: false, error: { code: 'session/close-timeout', message: 'driver still owns the port' } });
const pendingClose = (names) => router(() => new Promise(() => {}), names);
const frame = (lines = [], extra = {}) => ({
  type: 'snapshot',
  session: { id: 's1', path: 'COM18', baudRate: 115200 },
  lines, droppedLines: 0, streamSeq: 1, streamLines: lines.length, streamDroppedFrames: 0, ...extra,
});
const data = texts => ({ type: 'data', lines: texts.map(text => line(text)) });

async function bootSubscribed(t, r) {
  const booted = await prepare(boot({ router: r }));
  t.after(() => booted.logModel.dispose());
  booted.logModel.subscribe(() => {});
  await tick(); await tick();
  return booted;
}

// A1：冻结会话不冒「数据流已中断」，同场的未冻结会话照常冒（证明判据没被整体关掉）。
test('A1 静默判据：冻结豁免，未冻结照旧', async (t) => {
  const booted = await bootSubscribed(t, pendingClose(['s1', 's2']));
  emit(booted, frame([line('a')]));
  emit(booted, frame([line('b')]), 's2');
  await tick();
  void booted.logModel.closeSession('s1');
  await sleep(3400);
  const snap = booted.logModel.getSnapshot();
  assert.equal(sessionById(snap, 's1').streamSilentMs, 0);
  assert.ok(sessionById(snap, 's2').streamSilentMs >= 3000);
  // s2 不是活动面板时根本不渲染：切过去再断言，否则 byClass(undefined) 恒为空数组。
  booted.logModel.activateSession('s2');
  t.diagnostic(`s2 面板存在=${paneOf(renderPanel(booted).tree, 's2') !== undefined}`);
  assert.equal(byClass(paneOf(renderPanel(booted).tree, 's2'), 'dsl-presence-stream-silent').length, 1);
  assert.equal(byClass(paneOf(renderPanel(booted).tree, 's1'), 'dsl-presence-stream-silent').length, 0);
});

// A2：冻结丢 100 行 → 重拉快照（含这 100 行）→ 再丢 50 行。
test('A2 缺口折回：100 → 快照 → 50 = 150，但行已被快照补回', async (t) => {
  const booted = await bootSubscribed(t, closeTimeout());
  emit(booted, frame([line('base')]));
  const closing = booted.logModel.closeSession('s1');
  const lost = [];
  for (let f = 0; f < 10; f += 1) {
    const texts = Array.from({ length: 10 }, (_, i) => `f-${f}-${i}`);
    texts.forEach(text => lost.push(line(text)));
    emit(booted, data(texts));
  }
  await closing;
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's1').streamGapLines, 100);
  emit(booted, frame(lost, { streamSeq: 1, streamLines: 100 }));
  const rebased = sessionById(booted.logModel.getSnapshot(), 's1');
  assert.equal(rebased.lines.length, 100, '快照把冻结窗口的行原样补回');
  assert.equal(rebased.streamGapLines, 100, '同时仍记 100 行缺口');
  emit(booted, { type: 'data', lines: Array.from({ length: 15 }, (_, i) => line(`live-${i}`)), streamSeq: 3, streamLines: 165 });
  const final = sessionById(booted.logModel.getSnapshot(), 's1');
  t.diagnostic(`lines=${final.lines.length} gap=${final.streamGapLines}`);
  assert.equal(final.streamGapLines, 150);
});

// A3：旧 Host 的快照不带 streamSeq → 冻结窗口被折回两次。
test('A3 旧 Host 快照：缺口被折回两次', async (t) => {
  const booted = await bootSubscribed(t, closeTimeout());
  emit(booted, frame([]));
  const closing = booted.logModel.closeSession('s1');
  for (let i = 0; i < 3; i += 1) emit(booted, data([`y-${i}`]));
  await closing;
  emit(booted, { type: 'snapshot', session: { id: 's1', path: 'COM18', baudRate: 115200 }, lines: [line('old-1')], droppedLines: 0 });
  const old = sessionById(booted.logModel.getSnapshot(), 's1');
  t.diagnostic(`旧 Host 快照后 gap=${old.streamGapLines}`);
  assert.equal(old.streamGapLines, 6);
  emit(booted, frame([line('new-1')], { streamSeq: 1, streamLines: 1 }));
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's1').streamGapLines, 0, '要重载两次才清');
});

// A4：冻结期间手动重载 → 快照被接受并重绘，与「已停止刷新」矛盾。
test('A4 冻结中重载会话：内容刷新了，提示还说已停止刷新', async (t) => {
  const booted = await bootSubscribed(t, pendingClose());
  emit(booted, frame([line('a'), line('b')]));
  void booted.logModel.closeSession('s1');
  assert.equal(booted.logModel.reloadStream('s1'), true);
  emit(booted, frame([line('x'), line('y'), line('z')], { streamSeq: 1, streamLines: 3 }));
  const session = sessionById(booted.logModel.getSnapshot(), 's1');
  assert.equal(session.streamFrozen, true);
  assert.equal(session.lines.length, 3);
  assert.equal(byClass(paneOf(renderPanel(booted).tree), 'dsl-presence-frozen').length, 1);
});

// A5：清空日志确认了缺口，迟到快照又把它加回来。
test('A5 清空后再来快照：缺口复活', async (t) => {
  const booted = await bootSubscribed(t, closeTimeout());
  emit(booted, frame([]));
  const closing = booted.logModel.closeSession('s1');
  for (let i = 0; i < 3; i += 1) emit(booted, data([`x-${i}`]));
  await closing;
  booted.logModel.clear('s1');
  assert.equal(sessionById(booted.logModel.getSnapshot(), 's1').streamGapLines, 0);
  emit(booted, frame([line('h-1')], { streamSeq: 1, streamLines: 1 }));
  const after = sessionById(booted.logModel.getSnapshot(), 's1');
  t.diagnostic(`清空后 gap=0，迟到快照后 gap=${after.streamGapLines}`);
  assert.equal(after.streamGapLines, 3);
});
```

运行：`node --test --test-isolation=none test/review-appendix-probes.mjs` → 实测 `A1–A5` 全绿，diag 输出 `s2 面板存在=true`、`lines=115 gap=150`、`旧 Host 快照后 gap=6`、`清空后 gap=0，迟到快照后 gap=3`。

---

## 附录 B：复现命令

```powershell
# 全量
npm test

# 构建一致性
node scripts/build-client.mjs          # 期望：already up to date

# 只看本次新增用例
node --test --test-isolation=none test/disconnect-freeze.test.mjs

# 探针（把附录 A 存成 test/review-appendix-probes.mjs）
node --test --test-isolation=none test/review-appendix-probes.mjs

# 基线归档树对比（.git 不在本工作区时 worktree 不可用，用 archive 导出）
git archive -o base.tar 7d5d57f
mkdir baseline; tar -xf base.tar -C baseline
cmd /c mklink /J baseline\node_modules <本工作区 node_modules 绝对路径>
cd baseline; npm test      # 791 条；扣掉「无 .git」的 encoding 伪失败即 788/3
```

---

## 定点确认（第二轮 · 返修闭环核对）

| 项 | 值 |
|---|---|
| 核对范围 | 仅：① 冻结超时的边界（4999 / 5001）② 为 F5 改的 3 条既有断言 ③ 上一轮行为有无回退 ④ 全量 + 构建 |
| 被测版本 | `7d5d57f` 之上未提交改动 11 文件（新增 `model-constants.js` 的 `FREEZE_TIMEOUT_MS`、`snapshots.js` 补字段、改动 2 个既有测试文件） |
| 方法 | 真 `client.js` + `test/client-harness.mjs`；10 条独立探针（拦截 `setTimeout` 精确复现 4999/5001，另有一条真墙钟对照）+ 逐行读 diff + 1 处定点变异 |
| **结论** | **未闭环**：**B1 与 6 条必修（含 S1–S7）全部闭环**，但**本轮新增的冻结超时在「链路自己断掉」这条路上被自己的守卫挡掉**（必修 1 条），另有 5001 ms 边界的提示残留（小修 1 条） |

### 实跑数字

| 项 | 实测 | 自述 | 一致性 |
|---|---|---|---|
| `npm test` | **808 / 805 pass / 3 fail**，失败项与基线同名（`architecture …`、`locale metadata …`、`docs/DETAIL.md …`） | 808/805/3 | ✅ |
| 基线 `7d5d57f` | 791 / 788 / 3（上一轮已用 `git archive` 归档树复测） | 791/788/3 | ✅（+17 = 808） |
| `node scripts/build-client.mjs` | `client.js generated regions already up to date`；`client.js` 的 `git hash-object` 与我进场时取样一致 | 同 | ✅ |
| 17 条新用例 | 全绿（`test/disconnect-freeze.test.mjs` 17 个 `test(`） | 17 | ✅ |
| 超时解冻实测 | 我的用例 **5074 ms**；套件里自带用例 **5086 ms** | 5034 ms | ✅ 同量级（阈值 5000 + 轮询 100 ms） |
| 我的 10 条独立探针 | 10/10 绿（P1–P9，含 P2b 真墙钟对照） | — | — |

### 1. 超时的边界（4999 / 5001）

用拦截 `globalThis.setTimeout`（`ms === 5000` 时截获）在 **boot 之前** 安装，才能精确控制「结局先到」还是「超时先到」；墙钟 4999 的单点不可靠（1 ms 内谁先跑取决于事件循环），所以两边都用拦截器逐案精确复现，另用真墙钟跑了一次 5001 侧做对照。

| 边界 | 实测 | 结论 |
|---|---|---|
| **4999 ms**（结局先到） | `state=disconnected`、`closeFailure=null`、定时器 `cleared=true`、`pending=0`；把被清掉的那个回调强行再叫醒一次，`state` 仍是 `disconnected`、`closeFailure` 仍 `null`、面板 **0** 条 `dsl-presence-close-failed` | ✅ **没有「解冻了又报未响应」，也没有「已断开又被解冻」** |
| **5001 ms**（超时先到） | 5 s 先解冻（`recovery='timeout'`）→ 随后 `disconnected` 到达：`state=disconnected`，但 `closeFailure.recovery` **仍是 `timeout`**，面板上「**断开未响应，已恢复刷新** 宿主一直没回「已断开」…按钮仍是「断开」」与「已断开」**同时在场**（拦截器与真墙钟 5074 ms 两次结果一致） | ⚠️ **有双重结局**：状态机正确，**提示没有跟着改口**（见 Q2） |

附注（不是新问题，自述 §9.3 已披露，实测确认）：`disconnected` 到达后 `streamFrozen` 仍为 `true`，所以那一小段窗口里面板还挂着「正在断开…（已停止刷新）」，直到关闭结果或 2 s 轮询把记录收尾。4999 侧实测 `frozen=true` 即此。

### 2. 为 F5 改的 3 条既有断言 —— 逐条核实

diff 全文只有这 3 处变化，其余上下文行一字未动（`git diff -U12` 两个文件各 1–2 个 hunk）。

| # | 用例 | 自述「旧→新」是否属实 | 「tab 不消失 / 日志不丢 / 重试真的关掉」保护性断言 |
|---|---|---|---|
| 1 | `test/client.test.mjs:1637` closing an SSH tab closes the SSH session and a failed close keeps the tab | ✅ 属实：`state==='error'`+`error.code` → `state==='connected'`+`closeFailure.code`，理由（F5）与代码一致 | ✅ 全在：失败后 `snapshot.tabs` 仍含 `ssh-1`（**tab 不消失**），第二次点击后 `sessions` 与 `tabs` 都只剩 `['s1','s2']`、`closeCalls===2`（**重试真的关掉**）。该用例是 SSH，无日志断言 |
| 2 | `test/client.test.mjs:1746` a failed tab close keeps the tab and session… | ✅ 属实：`dsl-pane-error`+`/无法关闭会话/` → `dsl-presence-close-failed`+`/断开失败/`，且 Host 原话 `/port is still busy/` 仍在；另外**新增**了 `error === null`（比旧断言更严） | ✅ 全在：`close-tab` 按钮仍在、`dsl-term-tab` 仍 2 个（**tab 不消失**）、第二次点击后 `s1` 被移除且 `activeSessionId` 变 `s2`（**重试真的关掉**）。⚠️ **但自述 §7 第 2 行写的「日志不丢」在这条用例里并不存在**——它从头到尾没有 `lines` 断言（改前也没有）。「日志不丢」是第 3 条（`serial-log.test.mjs` 的 `lines.length===1`）承担的，那条确实在 |
| 3 | `test/serial-log.test.mjs:373` close failures keep logs and the session while retry closes and reopens the port | ✅ 属实：`state==='error'`→`'connected'`、`dsl-pane-error`→`dsl-presence-close-failed` | ✅ 全在：`lines.length===1`（**日志不丢**）、`retrySession` 返回 `ok`、`closeAttempts===2`、面板文本含 Host 原话（**重试真的关掉/重开**） |

**没有一条保护性断言被删或改弱**：三处改动都是「状态落点 + 提示载体」的迁移，被删掉的只有 `dsl-pane-error` 的两条断言（由 `dsl-presence-close-failed` 等价替换，仍是 singleton + 文案 + Host 原话）。唯一需要订正的是自述里那句「第 2 条用例断言日志不丢」——事实是它没有日志断言（第 3 条才有），不影响结论。

### 3. 没有回退（上一轮已确认的行为）

| 行为 | 独立复现 | 结果 |
|---|---|---|
| 对账三态：**补齐** | 冻结 100 行 → 失败解冻（`gap=0`）→ 快照 101 行 | `lines=101`、`gap=0`、`reconcile=recovered`、无缺口卡、无「可能有」提示 ✅ |
| 对账三态：**也缺** | 冻结 6 行 → 快照 2 行 + `droppedLines:30` | `reconcile=missing`、`droppedLines=30`、`gap=0`、丢行卡 1 张（30 行不可恢复）、缺口卡 0 张（**没有双报**）✅ |
| 对账三态：**决断不了** | 冻结 100 行 → 快照 10 行、`droppedLines` 不变 | `reconcile=unknown`、`gap=0`、「可能有未显示的数据」1 条、**文案里没有任何数字**（`/\d/` = false）✅ |
| 冻结提示**叠加不替换** presence | 冻结中推 `device/ambiguous` | 歧义提示 1 条 + 冻结提示 1 条 + 「刷新端口」按钮 1 个，三者同时在场 ✅ |
| 失败回 **connected** 且按钮「断开」 | `session/close-timeout` | `state=connected`、`error=null`、`closeFailure=session/close-timeout/resumed`、卡片按钮文案「**断开**」、`dsl-pane-error` **0** 条 ✅ |
| 静默豁免**不误报** | 冻结 + 宿主推 `state:connected` + 真 3.4 s | 冻结会话 `streamSilentMs=0`、0 条中断提示；同场未冻结会话 `3024 ms` + 1 条中断提示 ✅ |
| 超时后真结果才到 | 关闭 RPC 150 ms 后返回 `close-timeout` | `recovery` 由 `timeout` 改口成 `resumed`，`code` 保留，**不留「未响应」** ✅ |
| 定时器不泄漏 | 成功关闭 → 记录移除 | `pending=0`、`cleared=1` ✅ |

### 4. 发现的 2 条（本轮新增代码里的）

**Q1（必修）· 超时守卫把「数据流自己掉了」当成「宿主已给出结局」，于是不 thaw —— 正好把超时要救的那条路挡掉**

`serial-log-model.js:2222`（`#thawAfterFreezeTimeout` 的第二道守卫）：
```js
if (record.state === 'disconnected' || record.state === 'error') return;
```
`state === 'error'` 有两个来源：(a) 宿主真的把关闭做成了错误；(b) **日志流自己 error**（`serial-log-model.js:1102-1116`：`record.socket=null`、`state='error'`、`error=serialLog/stream-error`）。来源 (a) 的结局本来就会在 `:1314` 把定时器清掉，所以这道守卫实际只拦得住来源 (b) —— 而 (b) 恰恰是本次加超时的理由（「宿主卡死 / 链路断了就永远不回话」）。

实测（P3）：冻结中给最新那条流 `emit('error', {})` → `frozen=true`、`state=error`、`closeFailure=null`、面板同时挂着冻结提示与「连接错误」横幅、`streamSilentMs=0`（socket 已空，静默判据也不成立）；再把 5 s 的兜底回调叫醒 → **仍然 `frozen=true`**，不解冻、不提示、不留出口。此时用户点卡片按钮（`state==='error'` → `retrySession`）会 `await` 那个永远挂起的关闭 promise，等于卡死。也就是说：**本轮要修的「界面锁死」换了个入口又回来了。**

定点变异已证明修复方向可行且现有用例抓不到这个洞：把守卫改成只判 `state === 'disconnected'`，17 条新用例 **仍然全绿**（exit 0），P3 才变成 `frozen=false`、`recovery=timeout`。

建议（两行）：
1. 守卫不要看 `state`，改看「关闭结局是否已到」（如 `#closing` 已 settle 或新增 `record.closeSettled`；只留 `disconnected` 那一半也行，因为 `:1314` 已经清了定时器）；
2. 顺带 `:2227` 的 `record.error = null` 在 `socket === null` 时不要清 —— 变异后实测 `state=error` 但错误横幅 **0** 条，等于「报错了却说不出为什么」。

**Q2（小修）· 5001 ms 边界：结局迟到时「断开未响应」提示不撤**

`serial-log-model.js:1314` 只 `#clearFreezeTimeout(record)`，没有处理「超时提示已经在屏上」的情形；而 `closeFailure` 只在 `#freezeForClose`、`#resumeAfterCloseFailure` 与流 error 降级处被改写。于是 `recovery: 'timeout'` 会与 `state=disconnected` 并存（拦截器与真墙钟两次都复现，见 §1 表）。
建议：在 `:1314` 那个分支里，若 `record.closeFailure?.recovery === 'timeout'` 就清掉（或改写成「结局已到」），一条 `if` 即可。

**观察（不算问题）**：4999 侧 `streamFrozen` 在 `disconnected` 之后仍为 `true`，面板会短暂显示「正在断开…（已停止刷新）」，与自述 §9.3 披露一致，窗口由关闭结果或 2 s 轮询收尾。

### 定点确认结论

- **闭环**：B1 阻断（缺口双报/旧 Host 翻倍/清空后复活）与 F1–F6、S1–S7 全部按单改完，且都有守门用例；上一轮四项行为无回退；全量 808/805/3 与基线同名、构建一致。
- **未闭环**：Q1（必修，超时在「链路自己断了」时不生效，复现锁死）+ Q2（小修，5001 ms 提示残留）。

### 基准哈希（本轮进场两次取样一致）

| 文件 | `git hash-object` | `sha256` |
|---|---|---|
| `client-src/lib/i18n.js` | `e3676201336855d5c44324041333c097c40efbff` | `67c93acc713a3eb9010076480f6c70722c3e0ffcd4cdda9263925dc1bade0003` |
| `client-src/lib/model-constants.js` | `5ae831d10aaf0b87a02ef1cb43fb23dc7c223e65` | `e757ad2b36eeadf6ffeb76ccde36c7b70cf3a298c4165fdf52c152c5d0d07812` |
| `client-src/lib/panel-css.js` | `aba7701cf31e08c99d9f98e79863d15d3fe6bada` | `fed5be1a79fca0221d3a5f175262d049c3961865dd20cad26805464e77dfe73b` |
| `client-src/lib/snapshots.js` | `d6eb37a5b9b5c01a41e9646d01b159549cbb5677` | `d3d457b4c4d69e4f0722c7b176ed34d3dcb4c05f491b899fdcb420cf4167bfc2` |
| `client-src/model/serial-log-model.js` | `c1faabfe827e741ab98cef11d9a38b5808c09809` | `e1d37acd119fd308190cdb8ef34aa2a09a2ac9f10e567737dd260ef598e3f6dd` |
| `client-src/model/session-view.js` | `eee026c49fc56ac268b085802b779b1adc5b1667` | `0eb0ba9c62e461790a70782672bbf55d95d0d79b0272e7bc7a3f0408f6503d47` |
| `client-src/ui/cards.js` | `f4b6642bfd3c6a7dae102c956094241cc7cbde23` | `1e855a4a0c6a0f2f0a2fa75788f9ed2d25d7c40267ddc651047dd0a4b1923796` |
| `client-src/ui/terminal-view.js` | `2225a37ac817f16d22aab16dba78f62e08662411` | `bc96ba73106e85298128b613a9b7ac3fe8b206353ec8033585a78689fbc43aa0` |
| `client.js` | `238f34516e29d7cd466a8ff5e8f62014d37b6455` | `1f6433d2c04c7cae8bdb54ee4c1617cf8a027e6e912dacbc0bd943d416c4fc94` |
| `test/client.test.mjs` | `988f7fbd6f19c536bf5bdc8e5c81647fef62daab` | `e307edf65fac991201fcc384867942f343f4e72d21d8f5143bc75f22ef416e37` |
| `test/serial-log.test.mjs` | `65527edfec7517efbea0ea9e878df52a58fa6cb1` | `71162cbcd6d0634de353547cee1fcb41a1e2497b507ece210cde8dfba16427aa` |
| `test/disconnect-freeze.test.mjs`（未跟踪） | `480a99cb416645c047df662433e5227a5a498158` | `f4727563c5e776e056b484fe9624f6fb91dd941fab4f3386df739c4b53b7f4af` |

- 本轮只做过**一处临时变异**（Q1 守卫）与**一个临时探针文件**，均已还原/删除：`serial-log-model.js` 还原后 `sha256` 与上表一致、`client.js` 重新构建后 `git hash-object` 与我进场取样一致；`git status` 只剩被审的改动。
- 已删除的临时文件（留痕）：`test/review2-probe.mjs` — `sha256 4b5576ea570938e39ea0b0d4f9748914e07add1510fbe53f3e1ad7ebed1102c8`、`git hash-object 79a623391482e4ca41e19eb228193e112562b680`；`.review2-*.log`。

---

## 附录 C：第二轮探针（已实跑，10/10 绿；核心 3 条原样附上）

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot, byClass, makeRouter, prepare, renderPanel, sessionById, sessionList } from './client-harness.mjs';

const line = (text, hostTime = 1) => ({ text, hostTime });
const FREEZE_TIMEOUT_MS = 5000;
const socketOf = (booted, id = 's1') => booted.sockets.filter(item => item.path.includes(`sessionId=${id}`)).at(-1);
const emit = (booted, frame, id = 's1') => socketOf(booted, id).message(frame);
const paneOf = (tree, id = 's1') => byClass(tree, 'dsl-pane').find(node => node.props['data-dsl-pane'] === id);
const pendingClose = (names = ['s1']) => makeRouter({
  'serialLog/session/list': { ok: true, value: { sessions: sessionList(names) } },
  'serialLog/session/close': () => new Promise(() => {}),
});
const snapshot = (lines = [], extra = {}) => ({
  type: 'snapshot', session: { id: 's1', path: 'COM18', baudRate: 115200 },
  lines, droppedLines: 0, streamSeq: 1, streamLines: 0, streamDroppedFrames: 0, ...extra,
});
async function booted(t, router) {
  const b = await prepare(boot({ router }));
  t.after(() => b.logModel.dispose());
  return b;
}

// 关键：`client.js` 在 boot 时把 setTimeout 抄进 vm 沙箱，所以拦截器必须在 boot 之前装。
function instrumentFreezeTimer() {
  const armed = [];
  const cleared = new Set();
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.setTimeout = (callback, ms, ...args) => {
    if (ms !== FREEZE_TIMEOUT_MS) return realSetTimeout(callback, ms, ...args);
    const handle = { freezeTimer: true, unref() { return this; } };
    armed.push({ handle, callback });
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle !== null && typeof handle === 'object' && handle.freezeTimer === true) {
      cleared.add(handle);
      return;
    }
    realClearTimeout(handle);
  };
  return {
    armed, cleared,
    pending() { return armed.filter(entry => !cleared.has(entry.handle)); },
    fire(entry) { entry.callback(); },
    restore() { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}

// P1 —— 边界 4999ms：结局先到
test('P1 边界 4999ms: 结局先到 → 定时器被清、超时回调即便被叫醒也不改写', async (t) => {
  const clock = instrumentFreezeTimer();
  try {
    const b = await booted(t, pendingClose());
    emit(b, snapshot([line('base')]));
    void b.logModel.closeSession('s1');
    const timer = clock.pending()[0];
    assert.ok(timer);
    emit(b, { type: 'state', state: 'disconnected' });      // 比超时早 1ms
    const closed = sessionById(b.logModel.getSnapshot(), 's1');
    assert.equal(closed.state, 'disconnected');
    assert.equal(closed.closeFailure, null, '结局先到：不许留「未响应」提示');
    assert.equal(clock.cleared.has(timer.handle), true);
    clock.fire(timer);                                     // 强行叫醒
    const after = sessionById(b.logModel.getSnapshot(), 's1');
    assert.equal(after.state, 'disconnected');
    assert.equal(after.closeFailure, null);
  } finally { clock.restore(); }
});

// P2 —— 边界 5001ms：超时先到，结局迟到
test('P2 边界 5001ms: 超时先解冻，随后结局才到 → 提示是否改口', async (t) => {
  const clock = instrumentFreezeTimer();
  try {
    const b = await booted(t, pendingClose());
    emit(b, snapshot([line('base')]));
    void b.logModel.closeSession('s1');
    clock.fire(clock.pending()[0]);                        // 5000ms
    assert.equal(sessionById(b.logModel.getSnapshot(), 's1').closeFailure.recovery, 'timeout');
    emit(b, { type: 'state', state: 'disconnected' });     // 5001ms
    const late = sessionById(b.logModel.getSnapshot(), 's1');
    const notice = byClass(paneOf(renderPanel(b).tree), 'dsl-presence-close-failed');
    t.diagnostic(`state=${late.state} recovery=${late.closeFailure?.recovery} 提示条=${notice.length}`);
    // 实测：state=disconnected 且 recovery=timeout、提示条=1 —— 这就是 Q2。
  } finally { clock.restore(); }
});

// P3 —— 冻结期间数据流自己掉了
test('P3 冻结中 socket error → 超时兜底被 state=error 拦掉', async (t) => {
  const clock = instrumentFreezeTimer();
  try {
    const b = await booted(t, pendingClose());
    emit(b, snapshot([line('base')]));
    void b.logModel.closeSession('s1');
    socketOf(b, 's1').emit('error', {});                   // 链路断了
    assert.equal(sessionById(b.logModel.getSnapshot(), 's1').state, 'error');
    clock.fire(clock.pending()[0]);                        // 5 s 兜底
    const after = sessionById(b.logModel.getSnapshot(), 's1');
    t.diagnostic(`frozen=${after.streamFrozen} state=${after.state} recovery=${after.closeFailure?.recovery ?? 'null'}`);
    // 实测：frozen=true —— 没解冻。把 2222 行守卫里的 `|| state==='error'` 删掉后，17 条用例仍全绿而这里才解冻。
  } finally { clock.restore(); }
});
```
