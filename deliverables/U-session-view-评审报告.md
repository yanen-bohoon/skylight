# 评审报告 · U-038 会话视图收成一份权威投影（commit `e0ec5ce`）

- **结论：🟡 有条件通过**（0 条功能性缺陷；1 条阻塞项 = 「载荷顺序缺机械守护」，修法 10 行以内）
- **评审范围**：`session-view` 分支 `e0ec5ce`（已 rebase 到 main `5beb343`）相对 `5beb343` 的 8 个文件：
  `client-src/model/session-view.js`、`client-src/lib/snapshots.js`、`client-src/model/serial-log-model.js`、
  `client-src/lib/model-constants.js`、`client-src/lib/model-normalizers.js`、`client.js`、
  `test/session-view-shape.test.mjs`、`deliverables/U-session-view-自测记录.md`。
- **评审方式**：只读。没有改代码、没有 push、没有开 PR。除通读 diff 外，另行做了四项实测（见 §五）：
  全量测试、构建幂等、**与 main 的 `client.js` 逐字节行为对照**、**生成区顺序回退实验**。
- **不在本次范围**：卡片投影（item 39）、滚动几何（item 40）、host 侧。

---

## 〇、先直答任务点名的三个问题

| 点名问题 | 直答 | 关键证据 |
|---|---|---|
| **形状是不是只剩一处？** | **是。** 会话视图 84 个字段只在 `client-src/model/session-view.js` 定义一次；`snapshots.js` 复合空视图，`getSnapshot()` 展开当前视图；`ui/` 与 `lib/` 里没有第二份会话字段清单。 | 视图键集 ≡ 空视图键集（用例看守，我复跑通过）；`EMPTY_SERIAL_SNAPSHOT` 只剩 15 个非视图字段；`serial-log-model.js:4608-4611` 只剩展开，无逐字段搬运；`git grep` 在 `client-src/ui` 内 0 处会话字段字面量。 |
| **两个账本口径有没有被回退？** | **没有。** `droppedLines`（真丢）与 `archivedLines`（已归档）都在视图里、都从视图读出；`#applyDropCounts`/`#applyArchivedCount`/帧处理原样保留；面板两个数的显示逻辑未动，实测两个数都渲染出来了。 | 与 main 的 `client.js` 对照：同一场景渲染文本**逐字相同**；`snapshot.droppedLines=5`、`snapshot.archivedLines=3` 同时出现在面板文案里；账本用例 4/4 通过。 |
| **界面行为有没有变？** | **没有。** 现有用例**零改动**（本次提交没碰任何既有测试、没碰 `client-src/ui/`、没碰 `locale/`）；zh/en 两种语言下面板渲染文本与 main 逐字一致；空快照共用键值 **0 处差异**。 | §五 实测 1–5。 |

---

## 一、阻塞项（1 条）

| # | 位置 | 问题 | 依据 | 修改建议 |
|---|---|---|---|---|
| **B1** | `client.js:1470`（`lib/log-viewport` 生成区）＋ `test/client-src-drift.test.mjs:18` | 本次把 `lib/log-viewport` 生成区块**手工前移**到 `lib/snapshots` 之前（main 里它在 `lib/snapshots` 之后）。这个顺序现在是**载荷约束**：`lib/snapshots` 在模块初始化时调用 `createEmptySessionView()`，工厂要读 `LOG_ROW_HEIGHT`。但**没有任何测试或构建检查守护顺序**：`node scripts/build-client.mjs:404-419` 只在既有 marker 之间就地填充、从不重排；`client-src-drift.test.mjs` 只比对「生成区内容」和「接缝方向」。一旦未来的 rebase/合并把 marker 顺序改回去，故障是启动期 `ReferenceError`。 | 我做了回退实验（临时把块移回原位，已删除）：`boot failed as predicted: ReferenceError - Cannot access 'LOG_ROW_HEIGHT' before initialization`。作者在自测记录 §3.5 / §7.5 也自己承认这是「隐性约束」。注意本次 rebase 恰好就发生在 `client.js` 冲突解上（自测记录 §九 第 4 行），这个风险已经真实出现过一次。 | 二选一，都很小：① 在 `test/client-src-drift.test.mjs` 加一条顺序断言（把期望的 42 个 region id 顺序写成常量数组，`assert.deepEqual`）；失败信息里写明「重排生成区前请先读 `session-view.js:197-207`」。② 或把空视图改成惰性求值（`EMPTY_SERIAL_SNAPSHOT` 用 `get`/工厂），彻底去掉对加载顺序的依赖。建议 ①，改动最小、不碰源码。 |

> 说明：B1 不是功能 bug —— 当前产物行为正确（我逐字比对了渲染输出）。它卡的是**安全网**：本次重构新引入了一条不可见的载荷不变量，却没有一条用例能在它被破坏时说清楚为什么。

---

## 二、非阻塞建议（可选优化）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| N1 | `test/session-view-shape.test.mjs:122-138` | 第 3 条「顶层直接展开当前视图」现在只抽查 5 个键（`lines`/`visibleLines`/`levelFilter`/`selectedLineIds`/`sendDraft`）＋ `external`/`state` 两个标量。建议改成遍历 `activeView` 的全部键（跳过被聚合覆盖的 `status`/`session`/`baudRate`/`autoReconnect`/`maxLines`/`maxBytes`），断言同引用。 | 「顶层就是视图本身」是本卡最核心的不变量，现在只被抽样；如果将来只把一部分字段搬回去（正是本卡要消灭的形态），抽样可能漏掉。 |
| N2 | 自测记录 §5.1 | 「红」的证据是 `does not provide an export named 'EMPTY_SESSION_VIEW'`（模块解析期报错），这是「还没写」，不是「行为红」。建议补一条真红：在旧实现上跑新断言（例如键集断言），看它因为「空视图和视图键集不一致」变红。 | 红-绿证据要能证明**断言本身有效**，而不只是文件还不存在。 |
| N3 | `client-src/model/session-view.js:207` | `var cachedEmptySessionView` 是为了绕过生成区加载顺序的 TDZ。建议改成惰性求值，或把空快照的复合搬回 `serial-log-model.js`（`lib` 不再反向 import `model`），顺手把 B1 的顺序依赖连根拔掉。 | 注释解释得很清楚（加分），但它把「加载顺序」这个构建细节渗进了数据模型；`lib/snapshots.js:4` 的 `lib → model` 反向 import 也是同一件事的另一面。 |
| N4 | `client-src/lib/model-normalizers.js:332-334` | `draftSendState()` 从「每次 new 一个 frozen 对象」变成「返回共享单例 `EMPTY_SEND_DRAFT`」。建议在函数上补一句「返回共享冻结对象，调用方不得就地改写」。 | 行为等价（都是 frozen，全仓无身份比较、无就地改写路径），但「每次新建」→「共享」是实现细节的可见变化。 |
| N5 | `client-src/lib/snapshots.js:21-39` | `EMPTY_SERIAL_SNAPSHOT` 顶层因此比 main **多 32 个键**（`state`/`id`/`path`/`lineCount`/`sendDraft`/`dataBits`/`rts`…）。建议在交接里写明「快照对外形状变宽」。 | 我在 `client-src/ui` + `client-src/lib` grep 过 `snapshot.state`/`snapshot.sendDraft` 等，**0 命中**，所以渲染路径不受影响；但快照对外的可观测形状确实变宽了，属于文档义务而不是缺陷。 |

---

## 三、检查项核对（9 项必查清单）

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| 1 | **形状是否真的一处** | ✅ 通过 | 视图键集 ≡ `EMPTY_SESSION_VIEW` 键集（`session-view.js:209-299` vs `:83-194`，我逐键比对一致，84 键）。`snapshots.js:21-23` 只复合，剩 15 个非视图字段。`serial-log-model.js:4608-4611` 只剩展开；剩余显式赋值（`status`/`session`/`selectedPort`/`baudRate`/`autoReconnect`/`maxLines`/`maxBytes`）全是聚合/设置语义，不是会话字段搬运。`client-src/ui` 内 0 处会话字段字面量清单。 |
| 2 | **别名收敛是否彻底** | ✅ 通过 | 全仓 `git grep levels`：只剩 `model-helpers.js` 局部变量、`serial-log-model.setLevels` 参数名、`ui/sheets.js:335` 局部数组——没有字段读取。`externalSessionAttached` 只剩 `i18n.js:47/541` 的文案键（按任务约定：字典键不算字段）和调试文本。视图与快照顶层都没有这两个键（新用例断言，我复跑通过）。 |
| 3 | **与账本的合流** | ✅ 通过 | 两个口径都在：`session-view.js:158-159`（`droppedLines` / `archivedLines`），空视图 `:263-264` 同步补默认值。读取路径全在视图：`terminal-view.js:470-471`。写入逻辑未动：记录初始化 `serial-log-model.js:1012`、调用点 `:1310/:1344/:1356`、`#applyDropCounts`/`#applyArchivedCount` `:1475-1484`（本次 diff 只改了 import 与 `getSnapshot`，这些行不在 diff 内）。面板「两个数都显示、是 0 的不提、都为 0 整条不出现」的逻辑原样。**实测**：与 main 的 `client.js` 同场景渲染文本逐字相同，且 5（真丢）/3（已归档）两个数都出现在面板里。 |
| 4 | **生成物** | 🟡 见 B1 | 构建幂等 ✅：连跑两次 `node scripts/build-client.mjs` 都是 `already up to date`，`git status --short client.js` 为空。漂移测试 ✅ 7/7 实跑通过。`client.js` 的**手写半**与 main 逐行相同（164 行，去掉生成区后 byte-identical）→ 没有手工合并进来的代码。**但**生成区块的**位置**是手工挪的且不被守护 → B1。 |
| 5 | **行为不变的证据** | ✅ 通过（强） | ① 本次提交对既有测试文件 **0 改动**（`git show --stat`：只有新增 `test/session-view-shape.test.mjs`），不存在「放宽/删断言迁就新形状」；② 我把 main 的 `client.js` 与本次的 `client.js` 放在同一 harness、同一场景（两条会话 + data 帧 + dropped 帧 + stats 帧 + state 帧）下渲染：**zh 442 字符 / en 726 字符逐字相同**；③ `EMPTY_SERIAL_SNAPSHOT` 与 main 的 69 个旧键逐值比对：**0 处值差异**，只有两个同义键消失；④ `sessions` 里每条视图去掉两个同义键后**0 处值差异**（s1/s2 都验了）。 |
| 6 | **夹带改动** | ✅ 可接受（有披露） | `model-normalizers.js:3` 的 `ESP_LEVELS` import：这是**既有隐患的真修**（`:339` 用它，bundle 里因同作用域侥幸没炸，单独 import 模块才炸），且是本卡新用例能跑「非空过滤」路径的前提；与 `model-helpers.js:2` 既有写法一致，不算超范围。`model-constants.js:116/124` 新增 `DEFAULT_CHARSET` + `EMPTY_SEND_DRAFT`：前者是从 `model-normalizers` 搬过来的（全仓无其它引用点，我 grep 过），后者是「记录与空视图共用一份草稿空态」的必要件，**必要且最小**。 |
| 7 | **测试质量** | ✅ 通过（有 N1/N2） | 新用例断言的是**不变量**而不是复制实现：键集等价、工厂返回同一冻结对象、空快照逐字段同引用、同义键不存在、顶层与视图同引用。没有把 `session-view.js` 里的默认值再抄一遍。红-绿证据见 N2（红是模块解析错，偏弱）。 |
| 8 | **范围合规** | ✅ 通过 | `git show --stat`：未动 `client-src/ui/`、`locale/`、`host/`、`index.js`。样式与文案 0 改动（`i18n.js` 未被修改，`externalSessionAttached` 文案键保留）。卡片投影与滚动几何未动。 |
| 9 | **我自己跑一遍** | ✅ 通过 | `npm test`：**992 / 992 通过，0 失败，95532 ms，exit 0**（干净工作树、无临时文件时跑）。`node scripts/build-client.mjs` 两次均幂等。 |

---

## 四、复评要求

1. **必须**：为 B1 加一条顺序守护（或改成惰性空视图去掉顺序依赖）。改完请跑：
   - `node scripts/build-client.mjs`（两次，第二次必须输出 `already up to date`）
   - `node --test --test-isolation=none test/client-src-drift.test.mjs`（应 8 条）
   - `npm test`（应仍 992 条全绿；若新增用例则 992+N）
2. **必须**：新守护要证明**真红** —— 临时把 `lib/log-viewport` 块移回原位（或把期望顺序数组改乱一位），确认该用例变红且信息可读，再恢复。请把这一次红-绿贴进自测记录。
3. **可不阻断**：N1（把形状用例从抽样改成遍历）、N2（补一条行为红）、N3～N5 可下卡或就地补注释。其中 N1 建议同批复评一起做，成本很低。
4. 复评只看 B1 的守护是否到位、是否真红；其余不改判。

---

## 五、我实测的证据（可复现）

工作树状态：评审结束时 `git status --short` 为空，`client.js` 与提交逐字节一致。所有临时脚本与临时产物已删除。

1. **全量测试（干净树）**
   ```
   $ npm test        # node --test --test-isolation=none "test/*.test.mjs"
   ℹ tests 992  ℹ suites 0  ℹ pass 992  ℹ fail 0  ℹ cancelled 0  ℹ skipped 0
   ℹ duration_ms 95532.8636   （exit 0）
   ```
2. **构建幂等**
   ```
   $ node scripts/build-client.mjs
   client.js generated regions already up to date
   $ node scripts/build-client.mjs
   client.js generated regions already up to date
   $ git status --short client.js      # 空
   ```
3. **漂移测试** `test/client-src-drift.test.mjs`：`tests 7 / pass 7 / fail 0`。**账本用例** `test/dropped-ledger-client.test.mjs`：`tests 4 / pass 4 / fail 0`。
4. **与 main 的 bundle 行为对照**（main = `5beb343:client.js`，同一 harness、同一场景）
   ```
   [zh] rendered text identical: true (442 chars)
   [zh] ledger droppedLines=5 archivedLines=3   → 面板同时出现 5 与 3
   [en] rendered text identical: true (726 chars)
   [zh/en] top-level keys added by commit: id,path,name,kind,absenceTimeoutMs,reconnectDelaysMs,state,
           external,socketOpen,logScrollTop,logViewportHeight,logRowHeight,logTrimToken,logFollow,
           logFollowing,filterCount,searchOpen,sendDraft,sendStatus,sendError,lastBytesWritten,
           dataBits,parity,stopBits,flow,rts,dtr            （32 个，见 N5）
   [zh/en] active view identical after dropping aliases: true
   ```
   `sessions` 里的视图逐个验：`s1 removed: levels,externalSessionAttached | value diffs: (none)`，`s2` 同。
   顶层 `recentHistory`/`reusableDevices` 的差异只有 `lastUsedAt`（`Date.now()` 时间戳），与服务字段无关。
5. **空快照逐值对照**：main 的 `EMPTY_SERIAL_SNAPSHOT` 69 个旧键 → 新增 32 键、**只剩 `levels`/`externalSessionAttached` 两个键消失**、**共用键值 0 差异**（`maxLines`/`maxBytes`/`presencePolicy`/`baudRate`/`transport` 等都在其中）。
6. **生成区顺序回退实验**（证明 B1 是载荷约束）
   ```
   把 lib/log-viewport 块移回 lib/snapshots 之后 →
   boot failed as predicted: ReferenceError - Cannot access 'LOG_ROW_HEIGHT' before initialization
   ```
7. **`client.js` 手写半对照**：去掉全部生成区后，main 与新提交都是 164 行且 byte-identical → 没有手写代码被合进来，只有生成区块的**位置**变了（`client.js:1470` 现在是 `lib/log-viewport`，`:1600` 是 `lib/snapshots`，`:5092` 是 `model/session-view`；main 里 log-viewport 在 snapshots 之后）。

---

## 六、结论摘要（给协调者）

- 本卡把「会话形状三处来源」收成一处，**做到了**：视图/空视图/空快照三者键集一致、`getSnapshot()` 不再手抄、两个同义字段干净收敛、两个账本口径一点没回退、界面渲染与 main 逐字相同。
- 唯一卡点是**安全网缺口**：作者为了让空快照能复合空视图，手工把 `lib/log-viewport` 生成区前移，形成一条不被任何用例守护的载荷顺序约束；它已经在本轮 rebase 的 `client.js` 冲突里真实冒过一次头。补一条顺序断言（10 行内）即可通过。
- 复评只需核 B1 及其真红证据；N1～N5 不影响通过。

---

## 复评

- **复评结论：🟢 通过**（阻塞项 B1 已闭环，未发现新问题；剩余 1 条口径建议、2 条遗留项均不阻断）
- **复评范围**：`git diff c79aa5e c8c248c`（rebase 后的重构提交 → 修复提交，7 个文件）。另核对
  `git diff e0ec5ce c79aa5e -- client-src client.js test/log-render-budget.test.mjs test/session-view-shape.test.mjs test/client-src-drift.test.mjs`
  **为空**，说明 rebase 到 `81a2484` 没有夹带内容改动，本次唯一新增的改动就是那一笔修复。
- **复评方式**：只读。除通读 diff 外做了四项实测（见下）：常量唯一性 grep、与 main 的 `client.js` 逐段对比、构建幂等、旧依赖复现实验 + 全量测试。
  所有临时脚本与临时产物已删除，评审结束时 `git status --short` 只剩本报告。

### 一、逐项核对（协调者点名的 5 条）

| # | 核对项 | 结果 | 证据 |
|---|---|---|---|
| 1 | 常量只定义在叶子里一次 | ✅ | 唯一 JS 定义 `client-src/lib/model-constants.js:146`；全仓 grep `LOG_ROW_HEIGHT` 只有 import/使用：`log-viewport.js:8/:60/:117/:120`、`session-view.js:9/:148/:258`、`serial-log-model.js:12/:1001`、`test/log-render-budget.test.mjs:12`。`client.js` 生成区也只有一处 `const LOG_ROW_HEIGHT = 27;`（`:1345`，落在 `lib/model-constants` 区 `1199–1483` 之间）。`model-constants.js` 无任何 `import`（我 grep 过）→ 真叶子，不引入新环。 |
| 2 | 生成区顺序回到自然顺序、无手工痕迹、构建幂等 | ✅ | 与 main(`81a2484`) 的 `client.js` 逐段对比：region 序列 **43/43 完全相同**，**手写半 byte-identical**。当前顺序 `model-constants:1199 → snapshots:1483 → log-viewport:2182`，即 `log-viewport` 又回到 `snapshots` **之后**（我上次指出的手工前移已消失）。`node scripts/build-client.mjs` 连跑两次都 `already up to date`，`git status --short client.js` 为空。 |
| 3 | drift 7/7 + 旧依赖能复现 | ✅ | `test/client-src-drift.test.mjs`：**7/7**。复现实验（不改源码，只在临时 bundle 副本里把 `const LOG_ROW_HEIGHT = 27;` 从 `model-constants` 区搬回 `log-viewport` 区）→ **`ReferenceError - Cannot access 'LOG_ROW_HEIGHT' before initialization`**，与我上次同一条失败路径；对照当前 bundle 正常 boot。两边合起来证明这条约束确实由「`lib/snapshots` 初始化时要读 `log-viewport` 的常量」产生，不是随机现象。依赖已按我给的路线 ②（消除依赖）拆掉，因此**不再需要顺序断言，B1 关闭**。 |
| 4 | 除搬迁外有无其它改动；`log-render-budget` 是否必要 | ✅ 无夹带 | 修复提交只动 7 个文件：`log-viewport.js`、`model-constants.js`、`session-view.js`、`serial-log-model.js`、`client.js`、自测记录、`test/log-render-budget.test.mjs`。该测试的 diff **只有 import 路径**（`LOG_ROW_HEIGHT` 改从 `model-constants` import），`assert` 一行未动——不改就 import 不到常量，**必要且最小**。顺带核行为：与 main(`81a2484`) 同场景渲染文本逐字相同（我的场景 zh 438 / en 716 字符），账本 `droppedLines=5 / archivedLines=3` 仍在，`logRowHeight=27` 在快照顶层与视图里都对。 |
| 5 | 自跑 `npm test` | ✅ | **969 / 969 通过，0 失败，92779 ms，exit 0**（干净工作树），与协调者 Windows 侧 969/969 一致。 |

### 二、B1 闭环判定

- 我原来的两条路：① 加 region 顺序断言；② 消除顺序依赖。作者选了 **②**，且做得比 ① 更彻底：`LOG_ROW_HEIGHT` 是纯数值常量，挪进最早执行的叶子模块后，`lib/snapshots` 的初始化不再触碰 `lib/log-viewport`，`client.js` 的区顺序得以回到 main 的自然顺序。
- 我没有要求补断言：约束的**成因**已经不存在（上面的复现实验证明：只有人为把常量塞回 `log-viewport` 才会红），此时再加一条钉死区顺序的用例反而会把「构建不该关心的事」固化下来。
- 保留观察（不阻断）：`createEmptySessionView` 仍靠 `var cachedEmptySessionView` 的函数/变量提升，被 `lib/snapshots` 在 `model/session-view` 区之前调用。作者已在自测记录 §7.5 明示，属 `lib → model` 反向 import 的既有结构（我上次的非阻塞 N3），与本卡的顺序依赖无关。

### 三、剩余问题（都不阻断）

1. **测试计数口径过时（建议顺手改）**：自测记录 §十 与 §五 的「全量 992/992」是 rebase 到 `5beb343` 那一轮的口径；最终 rebase 到 `81a2484` 后基线降到 969（main 侧删掉了一批传输支路用例、新增了词汇表用例）。建议把 §十 的实测数字改成 969/969，或注明「992 为上一轮基线，最终基线 969」。只影响记录准确性，不影响代码。
2. **N1 仍未处理**：`test/session-view-shape.test.mjs:122-138` 的「顶层就是视图」仍只抽查 5 个键。属可选加固，不阻断。
3. 树里另一个 `27` 是 CSS `--dsl-log-row-h: 27px`（`panel-css.js:976`），是既有的第二种表示，被既有断言 `test/log-render-budget.test.mjs:701`（`e0ec5ce` 里就存在，本次未动）钉住，不算本次新增的重复定义。

### 四、复评实测记录（可复现）

```
region ORDER identical to main: true          （43 / 43）
hand half identical to main: true
TDZ simulation: boot failed as expected -> ReferenceError - Cannot access 'LOG_ROW_HEIGHT' before initialization
rendered zh identical to main: true (438 chars) | en: true (716 chars)
ledger: 5 / 3     logRowHeight: 27（快照与视图一致）

$ node scripts/build-client.mjs   ×2   → client.js generated regions already up to date
$ git status --short client.js        → 空
$ node --test --test-isolation=none test/client-src-drift.test.mjs → tests 7 / pass 7 / fail 0
$ npm test                            → tests 969 / pass 969 / fail 0（92779 ms, exit 0）
```
