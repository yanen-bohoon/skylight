# 评审报告 · item 37 丢行账本（一个口径，两个数）

- **结论：🟢 通过**（阻塞 0 条）
- 评审范围：`b3f975f`（基于 `bf212a3`，未 push）对 `dropped-ledger` 的唯一一次提交，共 16 个文件
  - 新增：`host/dropped-ledger.js`、`test/dropped-ledger.test.mjs`、`test/dropped-ledger-client.test.mjs`
  - 修改：`host/serial-session.js`、`host/log-archive.js`、`host/stream.js`、`host/agent-tool.js`、
    `client-src/model/serial-log-model.js`、`client-src/model/session-view.js`、`client-src/lib/snapshots.js`、
    `client-src/ui/terminal-view.js`、`client-src/lib/i18n.js`、`client.js`、
    `test/serial-session.test.mjs`、`test/stream-gap-client.test.mjs`、`test/disconnect-freeze.test.mjs`、
    `docs/ARCHITECTURE.md`（`git check-ignore` 命中 `.gitignore:26 /docs/*`，仅本地副本，不随提交）
- 评审依据：owner 冻结的口径（归档／真丢两数、0 不显示、未落盘归档恒 0、`droppedLines` 收窄为真丢、只加字段）
- 评审方式：只读，未改代码、未 push、未开 PR；自跑的 `npm test` 见第五节

---

## 一、三个必答问题

### 1. 账本是不是只剩一处？——**是**

| 证据 | 结果 |
|---|---|
| `host/dropped-ledger.js` 全文 107 行，零 `import`，只认行数不碰 I/O／时钟 | ✅ L0 纯数据模块 |
| `host/serial-session.js` 旧计数器 `#readOverflowLines`、`#readPurgedLines`、`#persistRejectedLines` 与旧方法 `#droppedLinesTotal()` 全部删除（`grep` 零命中） | ✅ |
| `host/log-archive.js` 旧 `#linesRejected` 删除，`linesRejected`／`linesLost`／`#reportFailure`／drain 超时四处统一取 `this.#ledger.dropped`（561-563、635-639、730、767、1126-1129） | ✅ |
| `host/stream.js` 旧 `streamDroppedLines` 局部计数器删除，改为每连接一本账派生（243-251、279） | ✅ |
| 全仓 `grep "(lost\|dropped\|rejected)\w*\s*\+="` 仅剩：账本内部 3 处、`LogRingBuffer`（挤出量唯一来源）、`serial-session.js:1826 #pendingDataDropped`（界面合帧统计，不是丢行账）、SSH 的 `ssh-*` 计数器（口径外，已申报）、`streamDroppedFrames`（帧数不是行数） | ✅ 无第二套行数累加 |

**唯一"看起来像第二套"的保留项是 `host/log-archive.js:628-631 stats().linesLost = pending + ledger.dropped`**：它统计的是"这一会话没能进文件的行数"，含**还在队列里没写出去的在途行**，回答的是写入器自身健康度问题，与面板两个数不是同一问题；`pending` 是写入器自己的队列深度，不是行数账本的第二份拷贝。判断：**保留合理**，只建议补一句交叉引用注释（非阻塞 #1）。

### 2. 口径有没有被某一类丢失原因绕过？——**没有**，四类逐一走通

| 丢失原因 | 落点 | 代码位置 | 验证 |
|---|---|---|---|
| 暂停溢出（驱动缓冲吃不下） | **真丢**，`lose()` 当场加 | `serial-session.js:1147` | 这些行从未进环、没有归档副本；账本单测 `dropped-ledger.test.mjs:143-153` 钉住；既有 `source-backpressure.test.mjs:645-814` 走真实会话断言 `droppedLines` 增长仍然成立 |
| 暂停中被清空／关闭 purge | **真丢**，`lose()` | `serial-session.js:1216` | 同上；`source-backpressure.test.mjs:651-699` 仍绿 |
| 落盘失败（写入器拒收／写盘抛错） | **真丢**，不进归档 | `serial-session.js:1313、1321-1322、1284-1286` | `decide(LOST, rejected)` + `notePersistLost()` 两笔都只进真丢；`dropped-ledger.test.mjs:164-179`（拒收批：`archived 0 / dropped 3`）与 `190-203`（失败行被挤出不再重复计）钉住 |
| 没进归档就被挤出 | **真丢**，`evict()` 无裁决时直接加 | `dropped-ledger.js:74-79` | `dropped-ledger.test.mjs:136-141`；无落盘场景 `181-188`（`archived 恒 0`） |
| 已落盘且被挤出 | **已归档**，只在挤出时结算 | `dropped-ledger.js:81-87` | `dropped-ledger.test.mjs:119-134`、`164-179` |

- **"先落盘、再进环"的顺序被用例钉住了**：`serial-session.js:1779-1789` 是 `#persistLines()` → `#buffer.append()`；`test/dropped-ledger.test.mjs:164-179` 用同一批三行、环只能装两行，写入器收下时 `archived=1/dropped=0`、拒收时 `archived=0/dropped=3`。**把这两步对调，该用例必红**（挤出先发生 → 无 run 可消费 → `dropped=1、archived=0`），不是镜像实现。
- **一行只进一个口径**：`decide('lost')` 的行挤出时"什么都不加"（`dropped-ledger.js:49-52、81-87`），真丢已在拒收那一刻由 `notePersistLost()` 记过；`notePersistLost()` 取地板（`101-106`）保证累计值重复上报不重复加，也没有把旧口径的 4001/4000 那条线弄回去。

### 3. 有没有未申报的行为变化？——**有一条半没写在自测记录的"行为变化清单"里**（都不阻塞）

| # | 位置 | 变化 | 影响 | 判定 |
|---|---|---|---|---|
| a | `client-src/model/serial-log-model.js:1536-1552 #reconcileFrozenWindow` | 它把 `frame.droppedLines` 的增量当"Host 发生了永久丢失"的判据。归档挤出不再抬高 `droppedLines`，所以冻结窗口里被"挤出去但已归档"的行现在走不到 `'missing'`，会落到 `'recovered'` 或 `'unknown'` | 只影响内部结论字符串：`'missing'` 与 `'recovered'` 界面表现一致（都不出 `frozen-unshown` 提示），且此时"已归档 N 行（可从日志文件补回）"卡片照样在场；最坏情况是多出一条 `'unknown'`（"可能有未显示的数据"）的软提示。**不产生假数字** | 非阻塞 #2：补一行注释／在自测记录里申报 |
| b | `client-src/model/serial-log-model.js:4187 getAiSummary()` | Agent 文本契约里 `droppedLines: N` 仍是老字段名，但数值已收窄为"真丢"，且没有 `archivedLines:` | Agent 读到的数会变小、看不出为什么。自测记录第七节第 2 条只申报了"没有 archivedLines 行"，没点明"数值含义也收窄了" | 非阻塞 #3：文本头追加一行即可（纯增量） |

另外两处"字段名没变但值域变了"的地方，开发**已申报且判断正确**，我复核无异议：
- `dropped` 帧的 `count` 现在是"这一下被挤出多少行"（可能含已归档行），可以大于 `total` 的增量 —— `test/dropped-ledger.test.mjs:221-225` 已把这个事实写成断言（`count 1 / total 0 / archived 1`）。唯一按 `count` 累加的消费方是 `serial-log-model.js:1338-1342`，且只在 `total` 缺失时的兜底分支，新 Host 一定带 `total`。
- SSH 会话的 `droppedLines` 保持 transcript 挤出量、`archivedLines` 恒 0（无归档副本）—— 与 `terminal-view.js:468-495` 的"0 不显示"天然一致，界面文案"真丢 N 行"对 SSH 也是准确的。

---

## 二、阻塞项（必须修复才能通过）

**无。**

---

## 三、非阻塞建议（可选优化）

| # | 位置 | 建议 | 理由 |
|---|---|---|---|
| 1 | `host/log-archive.js:628-631` | 在 `linesLost` 的注释里补一句"本式含在途行（`pending`），回答的是写入器健康度，与面板的 archived/dropped 不是同一问题"，并指向 `dropped-ledger.js` | 现在只有开发口头解释"公式不变的理由"，代码里读不出"为什么这里不是第二套账"。评审问一次就够了，下一个人会再问一次 |
| 2 | `host/dropped-ledger.js:64-70` | 在 `evict(total)` 的文档里写明"入参必须单调不减；`LogRingBuffer.clear()` 会把累计挤出量归零（`log-ring-buffer.js:93-98`），一旦有人给串口会话接一个'清空'命令，账本会因 `#evicted` 哨兵而静默停止记账（真丢会少算）"，或加一个 `reset()` | 今天 `SerialSession` 不调 `#buffer.clear()`（`grep` 零命中），所以**当前无缺陷**；但这是 L0 模块的隐式契约，不写下来就是给未来埋一颗"真丢少算"的雷，而这正是本卡要防的错 |
| 3 | `client-src/model/serial-log-model.js:4187` | `getAiSummary()` 文本头**追加**一行 `archivedLines: N`（追加在末尾，不动既有下标） | 纯增量、成本一行；否则 Agent 侧的 `droppedLines:` 变小且无从解释（第三节 b） |
| 4 | `client-src/ui/terminal-view.js:475-483` | 归档>0、真丢=0 时仍复用 `dsl-presence-stream-lost` 类名；建议加 `data-dsl-stream-lost-kind: 'archived'｜'lost'｜'both'`（或归档态换中性圆点，别用 amber 告警点） | 这个类名/节点存在性已被既有用例当作"永久丢失在场"的信号（如 `disconnect-freeze.test.mjs:309-313`）。加一个 kind 属性，后续 item 38/39 的消费方就不会把"仅归档"读成"有真丢" |
| 5 | `host/serial-session.js:1319-1322` | 在两行 `decide()` 上方注明"同一批内假设'先收下、后拒收'；当前 `SessionLogWriter.appendLines()` 是全收或全拒，若将来支持部分收下，这里要改成按写入器返回的下标分批记账" | `decide(ARCHIVED, accepted)` 排在 `decide(LOST, rejected)` 前面，隐含了批次内顺序。今天是安全的，但没有注释就没人知道这是一条前提 |
| 6 | `test/dropped-ledger.test.mjs` | 补一条"暂停溢出／暂停中清空 **在真实会话里**、且**挂着收下型写入器**时 `archivedLines` 仍为 0"的用例 | 现在"暂停两类只进真丢"只在账本纯函数层验证（`143-153`），真实会话层只验了挤出与落盘失败。补上这条，四类原因就都在真实接口上钉死了，复评也更好做 |
| 7 | `test/agent-tool.test.mjs:134,175` | 给 `serial_log` 结果补一句 `assert.equal(result.archivedLines, 0)` | `host/agent-tool.js:190-191` 新增的字段目前无任何断言；这是"对外形状只加字段"里唯一没被测试钉住的出口 |
| 8 | `test/dropped-ledger-client.test.mjs:115` | 用例名写的是"历史记录/回放界面同样只认这两个数"，但正文只验了快照两数与重复帧幂等，没有回放界面 | 名不副实的用例名会让后来人误以为回放路径已被覆盖；改名或补上回放路径二选一 |
| 9 | `deliverables/U-dropped-ledger-自测记录.md:32-33` | "Host 账本 7 条"与实际不符：`test/dropped-ledger.test.mjs` 实为 **8 条**（漏了"帧"那条），8+4=12 与"新增 12 条"的总数一致 | 只是清单漏项，数字总数没错，但复评时要能逐条对上 |
| 10 | `client-src/lib/i18n.js:178、672` | 无用键 `droppedLines: '已丢弃 {count} 行'` 已无任何 `t('droppedLines')` 调用；建议删除或改名为新口径 | 留着就是一条随时会被误用、且一用就与冻结口径打架的旧文案 |

**关于开发申报的已知边界（评审复核结论：偏差可接受，申报准确）**

- 现象：`decide('archived')` 发生在写入器"收下"那一刻（`serial-session.js:1321`），若这批行之后写盘失败，`onFailure` 报来的 `lostLines` 会进真丢，而这些行在 run 里仍标着 archived，之后被挤出会**再加一次归档**。方向是"高估可补回、真丢不少算"（乐观偏差），上界是一次写盘失败事件在途的一批（`MAX_PERSIST_QUEUE_BYTES` 以内），且写入器一旦失败就永久拒收（`#reportFailure` 置 `#failed`），窗口只有一次。
- 更简单的办法我找到了一个，但**确认它确实要动契约**：在 `notePersistFailure()` 里用写入器 `stats()` 的 `linesAccepted - linesPersisted`（= 收下但没写成的行数）调一个 `ledger.revokeNewest(pending)`，把 run 队尾的 `pending` 行从 archived 改判 lost。难点在于 `notePersistFailure()` 同时服务"真收下没写成"和"`reported:false` 的整批拒收"两种来源，后者本来就已经是 lost，误改会把**已落盘的行错判成真丢**（方向反转，比现在更糟）。开发选择"不猜"、留作另开卡（要写入器按批下标回传 `linesPersisted`），**这个判断是对的，我认可**；上面那条只作为下一卡的起点记录在此。

---

## 四、检查项核对

### 4.1 本卡必查清单（8 项）

| # | 检查项 | 结果 | 依据 |
|---|---|---|---|
| 1 | 账本只有一处 | ✅ | 见第一节问题 1；`dropped-ledger.js` 零 import；三处旧计数器全删；`linesLost` 保留理由成立 |
| 2 | 口径正确性（四类原因） | ✅ | 见第一节问题 2 表；顺序被 `dropped-ledger.test.mjs:164-179` 钉住；落盘失败进真丢不进归档（`190-203`） |
| 3 | 已知边界（收下但没写成） | ✅ 可接受，已准确申报 | 自测记录七.1 把机理、方向、上界与"更精确做法要改 `appendLines()` 契约"都写清了，与代码一致；另见第三节末的替代思路 |
| 4 | 对外形状只是加字段 | ✅ | `dropped`／`snapshot`／`stats` 帧、`getStats()`、`session/list` 的 `sessionStats`、`serial_log` 结果（`agent-tool.js:183-192` 经 `resultBase` 覆盖全部 5 个出口）都新增 `archivedLines`，既有字段名与接收方不变；`droppedLines` 语义收窄在三处消费点一致（Client 视图 `session-view.js:155-156`、面板文案 `terminal-view.js:468-495`、测试） |
| 5 | 界面按口径显示＋zh/en＋client.js 幂等 | ✅ | `terminal-view.js:472-477` 三态选键，"是 0 的不显示、都 0 整条不出现"；zh/en 各三键都在 `client-src/lib/i18n.js`（184-187、678-681），`locale/` 仍只有插件 meta（正确）；`node --test test/client-src-drift.test.mjs` 7/7 绿 = 生成区与 `client-src` 一致、可重放 |
| 6 | 测试质量 | ✅（有 3 处可补，已列非阻塞 6/7/8） | 12 条新用例（8 Host + 4 Client）；Host 侧 4 条走真实 `SerialSession`（真实装配器/环/传输，只把写入器换成返回 `{accepted,rejected}` 的桩，这是被测边界本身）；Client 侧走 `client-harness` 真实 `boot/renderPanel`；既有断言迁移未削弱覆盖（`serial-session.test.mjs:1164-1184` 的 deepEqual 是**加严**，`stream-gap-client.test.mjs:277-280` 还多断言了 `archived-lines === 0`）；"两个数各自为 0 时界面不显示"有断言（`dropped-ledger-client.test.mjs:85-102`） |
| 7 | 范围合规 | ✅ | 实际改动文件与自测记录第六节**逐条一致**，无夹带重构；`host/write-data.js`、SSH 连接装配、存储装配（已合 main 的三条）均未出现在 diff 中 |
| 8 | `npm test` 实测 | ✅ 964/964 | 见第五节 |

### 4.2 角色标准检查项

| 检查项 | 结果 | 说明 |
|---|---|---|
| 契约一致性 | ✅ | `archivedLines` 只增不改；两数口径与 owner 冻结表逐条对上；`droppedLines` 字段名、帧类型、接收方均未改 |
| 范围合规 | ✅ | 16 个文件全在申报清单内；`docs/ARCHITECTURE.md` 仅本地（`.gitignore:26 /docs/*`，`git check-ignore` 命中） |
| 无重复实现 | ✅ | 没有第二本账；复用了 `LogRingBuffer` 的挤出量、`dsl-presence-stream-lost` 节点与 `PresencePolicy` 文案位，未新造组件 |
| 简洁无过度封装 | ✅（一处可议） | 账本 107 行、4 个方法，`#runs` 相邻同类合并是必要设计（否则一次批量追加就长一个 run）；`host/stream.js:243-246` 给每条连接实例化一整本账只用到 `lose()/dropped`，算是"用一个类的两个成员"，但换来"计数只有一个来源"，符合本卡意图，不判过度封装 |
| 注释规范 | ✅ | 关键处都写"为什么"：`dropped-ledger.js:8-10`（顺序即口径）、`serial-session.js:1319-1320`、`1802-1803`、`terminal-view.js:468-469`、`serial-log-model.js:1343`；无逐行废话注释 |
| 边界异常 | ✅ | 非法 `kind` 抛 `TypeError`（`dropped-ledger.js:56-58`）；`lineCount()` 吃负值/NaN/小数归零向下取整（`18-21`）；`evict()` 对回退入参幂等（`71-72`）；`lose(0)` 不记账（`dropped-ledger.test.mjs:151-152`）；`#persistLines` 抛错分支仍记账（`1310-1316`） |
| 安全风险 | ✅ 无 | 本次只涉及诊断计数与文案，无 I/O 新增、无注入面、无敏感信息；`client.js` 由构建生成，内容与源一致 |

---

## 五、`npm test` 实测（评审自跑）

```
node --test --test-isolation=none "test/*.test.mjs"      (npm test)
ℹ tests 964
ℹ pass 964
ℹ fail 0
ℹ duration_ms 96213.59                                    (96.2s，约 100s，与申报一致)
exit code 0
```

- 新增用例单独跑：`test/dropped-ledger.test.mjs test/dropped-ledger-client.test.mjs` → **12/12 绿**。
- 生成区一致性：`test/client-src-drift.test.mjs` → **7/7 绿**，`client.js` 幂等、未手改。
- **关于仓库 `docs/*.md`**：`git ls-tree bf212a3 -- docs` 与 `git ls-tree HEAD -- docs` **同为 `ed3d211`**（只有两张 png），说明 `docs/ARCHITECTURE.md`／`DETAIL.md` 在基线里也不在版本库，3 条 `docs` 用例"基线红"的说法**成立**；本工作区把两份文档补进来后 964 全绿。**结论：不是本次提交引入的问题**，但 CI/评审用干净 checkout 跑仍会红 3 条，是否把这两份文档纳入版本库由 owner 定（开发已在自测记录七.4 提出）。

---

## 六、复评要求

1. **阻塞 0 条，可直接合入**；第三节 10 条为非阻塞建议，其中 #2（`evict()` 单调性写入契约）与 #6（暂停两类在真实会话层的用例）**建议在本卡内顺手补掉**，因为它们直接关系"真丢不许少算"这条底层口径的长期安全。
2. 若采纳 #2／#5／#6／#8 之一，请在本分支补提交后**走一次复评**（只核对改动行 + 重跑 `npm test`，不需要全额评审）。
3. 合入前请 owner 一并裁决：`docs/ARCHITECTURE.md`、`docs/DETAIL.md` 是否入库（影响 CI 3 条基线红），以及 `getAiSummary()` 何时补 `archivedLines:`（第三节 b / 非阻塞 #3）。
4. **后续卡片注意**：`droppedLines` 自本提交起只表示"真丢"。item 38（client 视图重构）、39（卡片）、40（视口）如果要展示丢行，**必须同时读 `archivedLines`**，不许把 `droppedLines` 当总量用，也不许在客户端再算一遍口径；`dropped` 帧的 `count` 是"被挤出多少行"而不是"丢了多少钱"，别混用。
5. 未评审（按任务边界）：client 视图重构、卡片、视口；SSH 侧丢行口径维持原样，本次不涉及。

---

## 七、评审签署

- 评审人：严过关（代码评审员）
- 结论：**🟢 通过**，阻塞 **0** 条，非阻塞建议 **10** 条
- 一句话判断：账本确实收成了一处、四类丢失原因没有一类被绕过、"先落盘再进环"的顺序被真实接口用例钉住；唯一的乐观偏差（收下但最终没写成 → 归档多算一次）方向安全、上界有限、申报准确，可接受。
