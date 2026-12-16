# U-log-persist-retention · P2 口径修复报告（寇豆码）

- 对应消息：定点确认五件闭环 + 顺手修掉 3 处 P2 口径瑕疵（都属于「数字对不上」）
- 工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`，基线 `70933b5`
- 环境 Windows / NTFS / Node v24.15.0；实验都在 `%TEMP%`，没碰真实 `logs` 目录
- 未动已闭环的五件（默认值 / 作用域 / 排空超时 / 队列上限 / 坏行分页）；`client-src/**` 零改动

---

## 1. P2-1 · 会话总账与写入器总账逐场景相等

### 根因

写入器**第一批被拒**的行被算了两遍：写入器在自己这一侧先 `#linesRejected += n`，再把
`lostLines`（已含这一批）通过 `onFailure` 报给会话；会话拿到基数后，又按 `appendLines()`
返回的 `rejected` 再加一次。于是会话总账 = 写入器总账 + 首批被拒行数
（评审实测 `4001 vs 4000`、`3 vs 2`）。

### 修法

- `appendLines()` 的返回值新增 `reported` 标志：
  - `reported: true`：这一批**已经**被算进刚刚那次 `onFailure` 的 `lostLines` 里
    （目标消失的「新写入起点」检查、以及触发队列溢出告警的那一批）；
  - `reported: false`：没进过上报（关闭/已失败句柄的拒绝、溢出之后的后续批次），会话侧要自己补记。
- 会话侧 `#persistLines`：`reported === true` 时**不再累加**；其余情况照旧（已宣布过就 `+=`，
  没宣布过就以上报值为基数）。
- 会话侧 `notePersistFailure`：写入器报来的 `lostLines` 是**累计值**，所以用
  `max(当前, 上报值)` 而不是相加（相加同样会重复算）。

### 实测（`_evidence4.mjs`，真实串口会话对象）

```
--- 总账一致（目标消失）---
session.rejectedLines = 1   writer.linesLost = 1   session.droppedLines = 1   相等 = true
--- 总账一致（队列溢出）---
灌了 39 批后：session.rejectedLines = 78000   writer.linesLost = 78000
              writer.linesRejected = 2000    相等 = true
```

修复前这两个场景分别是 `2 vs 1`、`78001 vs 78000`（会话多出正好「首批被拒行数」）。
用例「总账一致（P2-1）：首批被拒的行只算一次，会话与写入器逐场景相等」把两个场景都钉住
（还断言 `session.getStats().droppedLines` 同数）；变异 **N19**（把 `if (reported) return;` 去掉）→ 红。

---

## 2. P2-2 · `flush` 超时的 `details` 不再「说 0 行、丢 3 行」

### 根因

超时那一刻，在途批次已经从内存队列里被取走，`#queue.length === 0`，而真正没写进文件的
是 `accepted − persisted = 3`。旧 `details` 报的是 `queuedLines: #queue.length` → 0，
`linesLost` 却是 3，自相矛盾。

### 新口径

```js
{ drainTimeoutMs, pendingLines, linesLost }
```

- `pendingLines`：**已经收下但还没写进文件**的行数（`accepted − persisted`，含在途批次）——
  这才是「这次超时会导致多少行丢」的数字；
- `linesLost`：同一时刻的总丢失数（`pendingLines + linesRejected`）；
- 旧的 `queuedLines` **删掉**（它在超时点必然偏小，只会误导）。

### 实测

```
error.code = logs/drain-timeout
details = {"drainTimeoutMs":1000,"pendingLines":3,"linesLost":3}
耗时 = 1009 ms    writer.linesLost = 3
```

用例「flush 超时的 details（P2-2）」断言 `pendingLines === linesLost === 3`、
`details.queuedLines === undefined`、且 `writer.stats().linesLost === 3`；变异 **N20**
（改回 `queuedLines: this.#queue.length`）→ 红。

---

## 3. P2-3 · `maxBytes` 小于一行时只返回一整行

### 根因

「一行比一页长」的增长分支用了 `more.lastIndexOf(0x0a)`：一次读 64 KiB，取**最后一个**
换行，于是 `maxBytes=16` 会把后面几十行一起塞进这一页（实测约 64 KiB），与 README
「一页至少包含一整行」不符。

### 修法

增长分支改成 `more.indexOf(0x0a)` —— 取**第一个**换行，正好一行。

### 实测

```
--- 小页（maxBytes=16，一行 200 B）---
maxBytes=16 返回字节 = 238   一行字节 = 238   等于一行 = true
nextOffsetBytes = 238        是否 64 KiB = false
第二页字节 = 238             eof = true
```

用例「小页（P2-3）：maxBytes 小于一行时只返回一整行，不放大到 64 KiB」断言返回字节
**恰好等于**第一整行的长度（238 B）且 `< 1024`，第二页从 `nextOffsetBytes` 开始是第二行；
变异 **N21**（改回 `lastIndexOf`）→ 红。

---

## 4. 变异与回归

- 变异总数 36（上一轮 33 + N19/N20/N21），**36 条全红**；用例 27 → **30 条**。
  （N14 的注入点因 `flush` 里多了 `pendingLines` 计算而更新，实测仍红：`flush` 不抛错 → 两条超时用例红。）
- `npm test`：**879 条 / 3 失败**，与基线 849 条 3 失败**逐条同名**（`architecture: the documented L0 list…`、
  `locale metadata…`、`docs/DETAIL.md…`，都是既有文档缺失）。
- `node scripts/build-client.mjs` → `client.js generated regions already up to date`；
  `git status --short client.js client-src` 为空。

## 5. 复跑方式

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-persist.test.mjs      # 30 pass
npm test                                                          # 879 / 3（与基线同名）
node deliverables/evidence/log-persist-evidence4.mjs <临时目录>    # 两处总账 / 超时 details / 小页
```
