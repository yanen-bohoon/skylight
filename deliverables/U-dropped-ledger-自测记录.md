# 自测记录 · item 37 丢行账本——一个口径，两个数

分支 `dropped-ledger`（从 `serial-scope-funnel` bf212a3 切出）。
自测命令：`npm test`（`node --test --test-isolation=none "test/*.test.mjs"`）。

## 零、红-绿

**红（先写用例，此时 `host/dropped-ledger.js` 还不存在）**

```text
✖ test/dropped-ledger.test.mjs
  Error [ERR_MODULE_NOT_FOUND]: Cannot find module
  '...\dropped-ledger\host\dropped-ledger.js' imported from
  '...\dropped-ledger\test\dropped-ledger.test.mjs'

✖ 缓冲两个数：快照同时给出已归档与真丢，视图两个都读
  actual: undefined, expected: 3      ← 客户端还没有 archivedLines

✖ 缓冲两个数：英文界面同样按口径分两句
  actual: 'Host buffer overflowed: 5 lines are unrecoverable ...'
  expected: /3 line\(s\) archived/
```

**绿**（实现并重建 `client.js` 之后）

```text
ℹ tests 964
ℹ pass 964
ℹ fail 0
```

新增用例 12 条：Host 账本 8 条（`test/dropped-ledger.test.mjs`），Client 4 条
（`test/dropped-ledger-client.test.mjs`），其中 Host 第 1 条同时是纯函数单测，第 8 条是帧。
复评整改又加 4 条（见第八节），总数 16。

> `npm test` 的 3 条 `docs/*` 用例（`architecture: the documented L0 list …`、
> `locale metadata …`、`docs/DETAIL.md exists …`）在这个 worktree 里因为
> `.gitignore` 写了 `/docs/*` 而缺少本地文档，是**基线红**（HEAD 同样红，与本次改动无关）。
> 从主仓库把那两份本地文档拷过来、并把 `dropped-ledger` 加进 L0 清单后，全套 964 条转绿；
> 文档不随代码提交（git 忽略），见「七、未覆盖项」。

## 一、口径（冻结）

| 数 | 含义 | 记法 |
|---|---|---|
| **已归档 `archivedLines`** | 可补回：环形缓冲挤出，但该行**先**写进归档文件 | 挤出 ∧ 写入器收下 |
| **真丢 `droppedLines`** | 不可补回：暂停溢出、暂停中被清空、落盘失败，以及任何「没进归档就被挤出」的行 | 挤出 ∧ 没进归档；或暂停/落盘直接认定 |

- 两个数都显示，**是 0 的那一个不显示**；两个都是 0 时整条提示不出现（与今天一致，不制造噪声）。
- 没有开启落盘时，归档恒为 0，真丢口径与原 `droppedLines` 一致。
- 一行只记一次：写入器拒掉的行在拒掉那一刻进真丢，之后被环挤出不再重复加，也不会计进归档。

## 二、顺序即口径

`host/serial-session.js` 的 `#appendLines` 本来就是「先 `#persistLines`、再 `#buffer.append`」。
账本依赖这个顺序：**同一批行**的写盘结果先 `decide()`，之后这一批（或更早的行）被挤出时才结算。
所以同一行「写盘成功 → 挤出」进 `archivedLines`，「写盘失败 → 挤出」进 `droppedLines`。

用例 `test/dropped-ledger.test.mjs · 丢行口径·顺序`：
三行灌进只能装两行的环（一批），
- 写入器收下：`archivedLines = 1, droppedLines = 0`
- 写入器拒掉：`archivedLines = 0, droppedLines = 3`

这条用例就是把「先落盘、再进环」钉住：顺序反了，两种结果就一样了。

## 三、验收标准逐条自测

| # | 要求 | 自测方法 | 结果 | 证据 |
|---|---|---|---|---|
| 1 | 账本只有一处 | 读 `host/dropped-ledger.js`；`serial-session`/`stream`/`log-archive` 不再各有计数器 | 通过 | `#readOverflowLines`/`#readPurgedLines`/`#persistRejectedLines`/`#linesRejected`/`streamDroppedLines` 变量全部删除，改账单例 |
| 2 | 顺序即口径 | `dropped-ledger.test.mjs · 顺序：同一批行…` | 通过 | 见上节数字 |
| 3 | `dropped` 帧与快照只加字段 | `dropped-ledger.test.mjs · 帧`；`serial-session.test` 既有帧断言迁移 | 通过 | `count/total` 保留，新增 `archivedLines`；`droppedLines` 现在只表示真丢（行为变化，见第四节） |
| 4 | 界面两个数、0 不显示 | `dropped-ledger-client.test.mjs` 四条 | 通过 | 标题三选一；`data-dsl-stream-lost-lines` 与 `data-dsl-stream-archived-lines` 各自独立 |
| 5 | 两份语言 | `i18n.js` zh/en 各三键 | 通过 | 英文用例断言不出现中文 |
| 6 | 红-绿 | 见第零节 | 通过 | 先红后绿，未先写实现 |

## 四、行为变化清单（必须单列）

1. `SerialSession#droppedLines`（`getStats()`/帧/快照）**不再是四项之和**：环形缓冲挤出且已归档的行
   从它里面移出，进入 `archivedLines`。同一场溢出，`droppedLines` 的数值会比以前小。
2. `dropped` / `snapshot` / `stats` 帧与 `session.getStats()`、`session/list` 的 `sessionStats`：
   **新增** `archivedLines`；`droppedLines` 字段名与接收方不变，含义收窄为「真丢」。
3. `host/agent-tool.js` 的 `serial_log` 结果新增 `archivedLines`（与快照同源）。
4. 面板文案：`droppedLines` 那条提示改成「已归档 N 行 / 真丢 M 行」三态；0 的那个不提。
5. 文案改名（影响既有断言，已迁移）：zh `streamLostTitle` 由「N 行不可恢复」改为「真丢 N 行」；
   body 改成同时解释两个口径。新增 `streamLostTitleArchived`、`streamLostTitleBoth`。
6. `LogRingBuffer.droppedLines`（缓冲自身的挤出量）不变；SSH 终端会话的 `droppedLines` 不变。
7. `SessionLogWriter.stats().linesLost` 公式不变（pending + rejected），只是 rejected 改由账本提供。
8. **（补申报）冻结对账的判据变松**：`client-src/model/serial-log-model.js` 的 `#reconcileFrozenWindow`
   把 `droppedLines` 的增量当「Host 发生了永久丢失」的判据。口径收窄后，冻结窗口里
   「被挤出但已归档」的行不再抬高 `droppedLines`，同一帧的结论会从 `missing` 落到
   `recovered`（行齐）或 `unknown`（快照也缺）。它**不产生假数字**（界面仍按 Host 两个数显示）；
   这是判据语义的变化，用例
   `test/disconnect-freeze.test.mjs · 失败回退·归档挤出` 与 `· 只有归档在涨且快照也缺` 钉住。
9. **（补申报）`getAiSummary()` 里 `droppedLines:` 的数值同样收窄**：Agent 的文本头里这个数
   现在是「真丢」，不再含归档挤出；文本头没有 `archivedLines:` 一行，所以 Agent 看到数变小
   也看不到另一半。这是文本契约的增量，留待另开卡（见第七节第 2 条）。

## 五、既有断言的迁移（逐条）

| 文件:行 | 原断言 | 现在 | 为什么 |
|---|---|---|---|
| `test/serial-session.test.mjs:146` | 快照对象无 `archivedLines` | `archivedLines: 0` | 帧新增字段，deepEqual 必须带上；无落盘 → 0 |
| `test/serial-session.test.mjs:167` | 同上（`getSnapshot()`） | 同上 | 同上 |
| `test/serial-session.test.mjs:191` | 同上（订阅快照） | 同上 | 同上 |
| `test/serial-session.test.mjs:1169` | `{ type:'dropped', count:1, total:1 }` | 追加 `archivedLines: 0` | 未挂写入器：挤出即真丢，`total` 仍是 1 |
| `test/serial-session.test.mjs:1182` | `getStats()` deepEqual 无归档 | 追加 `archivedLines: 0` | `getStats()` 新增字段 |
| `test/stream-gap-client.test.mjs:278` | `/500 行不可恢复/` | `/真丢 500 行/` + 断言 `data-dsl-stream-archived-lines === 0` | 文案按新口径改名；归档为 0 时只出现真丢 |
| `test/disconnect-freeze.test.mjs:312` | `/30 行不可恢复/` | `/真丢 30 行/` | 同上 |

## 六、涉及文件

**新增**
- `host/dropped-ledger.js` —— L0 纯数据：`decide` / `evict` / `lose` / `notePersistLost` 与两个 getter，零 import。
- `test/dropped-ledger.test.mjs` —— 10 条：账本结算、无裁决挤出、暂停溢出与清空（纯函数）、累计丢失取地板、顺序、无落盘、落盘失败、帧、暂停溢出与暂停中关闭（真实会话，第八节补）。
- `test/dropped-ledger-client.test.mjs` —— 4 条：两数同帧、0 省略、英文文案、重复帧幂等。

**修改**
- `host/serial-session.js` —— 挂账本；`#droppedLinesTotal` → `#dropFigure`；8 处出口（getStats、两种暂停丢失帧、两种缓冲挤出帧、快照、stats）改口径并加 `archivedLines`；`#persistLines` 把收下/拒掉的批次交给 `decide()`。
- `host/log-archive.js` —— `#linesRejected` 改为账本；`linesRejected`、`linesLost`、drain 超时与 `#reportFailure` 都从账本取数。
- `host/stream.js` —— 每条连接的 `streamDroppedLines` 改为从账本派生。
- `host/agent-tool.js` —— 结果加 `archivedLines`（既有 `droppedLines` 不变）。
- `client-src/model/serial-log-model.js` —— 收 `archivedLines`；`#applyDropCounts`/`#applyArchivedCount` 收敛三处帧处理。
- `client-src/model/session-view.js`、`client-src/lib/snapshots.js` —— 视图带上 `archivedLines` 与默认值。
- `client-src/ui/terminal-view.js` —— 两个数按「0 省略」显示，同一节点不新造组件。
- `client-src/lib/i18n.js` —— zh/en 各三键，两份语言。
- `client.js` —— 由 `node scripts/build-client.mjs` 重建的生成区（不手改）。
- `test/serial-session.test.mjs`、`test/stream-gap-client.test.mjs` —— 见第五节。
- `test/disconnect-freeze.test.mjs` —— 第四节第 8 条的断言迁移（312 行）＋两条冻结对账用例（第八节补）。
- `docs/ARCHITECTURE.md`（**仅本地副本，git 忽略**）—— L0 模块清单加 `dropped-ledger`。

**复用**（没有另造）
- `LogRingBuffer` 的挤出量仍是唯一来源，账本只消费它。
- 面板提示复用既有的 `dsl-presence dsl-presence-stream-lost` 节点与 `PresencePolicy` 文案位置。

## 七、未覆盖项 / 遗留

1. **写入器「已收下但最终没写成」的行**：`decide('archived')` 发生在收下那一刻，之后写盘失败
   报来的 `lostLines` 计入真丢。若这些行之后又被环挤出，归档数会**多算一次**（真丢不会少算；
   两者相加会大于挤出量）。要用「已 fsync 的行」精确划界，需要把写入器的
   `linesPersisted` 按批下标接进账本——那会改 `appendLines()` 的返回契约，超出本卡边界，先留。
2. `getAiSummary()` 的文本头仍只有 `droppedLines:` 一行（没有 `archivedLines:`），因为它是
   Agent 的文本契约，不是面板。要展示两个数需要另开卡。
3. SSH 终端会话的 `droppedLines` 不参与（没有归档副本），其值为 transcript 的挤出量；
   `archivedLines` 对 SSH 恒为 0。
4. `docs/ARCHITECTURE.md`、`docs/DETAIL.md` 被仓库 `.gitignore`（`/docs/*`）排除，不在提交里。
   CI/评审 checkout 若没有这两份文件，基线就有 3 条 `docs` 用例会红；建议由 owner 决定
   是否把这两份文档纳入版本库。
5. 没有引入真实串口/真实磁盘满的端到端演练：顺序与两个口径用假写入器钉住，
   「写盘真失败」的路径复用既有 `test/log-persist.test.mjs`（全绿）。

## 八、复评整改（追加提交）

复评结论 🟢、0 阻塞，先 `git rebase main`（main 到 `979fe7a`），再把复评要求的两条未申报、
两条建议与 rebase 一起做成追加提交（不 amend）。

### 8.1 rebase

- `git rebase main`：base `bf212a3` → `979fe7a`，**无冲突**；本卡提交被重写成新 SHA。
- rebase 后先跑一遍：984 条里只有 `architecture: the documented L0 list …` 红，原因是 main 新增
  L0 模块 `write-data`，而本地 `docs/ARCHITECTURE.md`（git 忽略的本地知识）还停在上一次拷贝。
  把 `write-data` 补进本地副本后 `npm test` 988/988 绿；**文档改动不入库**（`.gitignore:26 /docs/*`）。
- 追加提交之后主仓 `docs/*` 的同步仍由 owner 决定，见第七节第 4 条。

### 8.2 两条未申报 → 第四节 8、9

- 冻结对账（`#reconcileFrozenWindow`）拿 `droppedLines` 增量当永久丢失判据，口径收窄后同一帧
  会从 `missing` 落到 `recovered`/`unknown`。已写进第四节第 8 条，并用两条用例钉住：
  - `test/disconnect-freeze.test.mjs · 失败回退·归档挤出（行都在）`：快照 `archivedLines: 30`、
    `droppedLines: 0` → `recovered`，面板只显示「已归档 30 行」，不出现真丢。
  - `test/disconnect-freeze.test.mjs · 只有归档在涨且快照也缺`：同样的 30 行归档 + 快照行数不足
    → `unknown`（不是 `missing`），提示「断开期间可能有未显示的数据」且不带数字。
- `getAiSummary()` 的 `droppedLines:` 数值同样收窄，已写进第四节第 9 条（只申报，不动 Agent
  文本契约；补 `archivedLines:` 一行另开卡）。

### 8.3 两条建议

1. **`evict` 单调性写进契约**：`host/dropped-ledger.js` 的 `evict(total)` 文档注明入参是累计
   挤出量、**只能单调不减**；回退会被当成「没有新的挤出」而静默少算真丢；要支持清空必须新增
   `reset()` 并同时决定清空时两个数怎么处理，不许用一个更小的 `total` 糊过去。
2. **两条真实会话用例**（挂「收下型」写入器，证明暂停两类只进真丢、归档不涨）：
   - `test/dropped-ledger.test.mjs · 暂停溢出：真实会话停摆到安全窗口上限…`：5 Mbaud 下
     安全窗口 ≈139 ms，按住读取到点后告警帧与 `getStats()` 同一个真丢数、`archivedLines = 0`。
   - `… · 暂停中关闭：驱动里被清空的尾巴只进真丢…`：按住 20 ms 后关闭，`close-while-paused`
     记账 `count > 0`，`droppedLines` 只加这一笔、`archivedLines` 不变。

### 8.4 数字更正

- 复评非阻塞 #9 指出的清单笔误已改：`test/dropped-ledger.test.mjs` 首版的 Host 条目是 **8**
  （不是 7），本节的真实会话补 2 条后是 **10**；全套新增用例 16 条（Host 10 + Client 4 + 冻结 2）。

### 8.5 测试尾部（rebase + 追加改动之后）

```text
ℹ tests 988
ℹ pass 988
ℹ fail 0
```
