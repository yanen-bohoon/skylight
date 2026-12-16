# U-log-persist-retention · P2 口径定点确认报告（定点确认工人）

- 角色：定点确认工人，只核对、不改源码。本报告所有数字均为**本轮自跑**，不引用开发者自报。
- 仓库（工作区）：`C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist`（未新建工作区/分支）
- 基线：`70933b5`；改动仍未提交（`git status` 与上轮一致）
- 环境：Windows / NTFS / Node v24.15.0
- 被测对象：`host/log-archive.js`、`host/serial-session.js`、`test/log-persist.test.mjs`
- 开发者报告：`deliverables/U-log-persist-retention-P2口径修复报告.md`

## 0. 结论速览

| 项目 | 结论 |
|---|---|
| P2-1 总账逐场景相等 | **闭环**（目标消失 1=1；队列溢出 78000=78000） |
| P2-2 超时 details 口径 | **闭环**（`{drainTimeoutMs:1000, pendingLines:3, linesLost:3}`，`queuedLines` 已消失） |
| P2-3 小页不放大 | **闭环**（238 B / `nextOffsetBytes=238` / 第二页 238 B 且 `eof`） |
| 已闭环五件回归 | **5/5 未破** |
| `npm test` | 879 条 / 876 通过 / 3 失败，3 条失败与基线**逐条同名** |
| 新增用例 27→30 | **确认在跑**，30 条全绿 |
| 变异 N19/N20/N21 | **3/3 必红**，各只打红对应那一条（29 pass / 1 fail），源码哈希已还原 |
| `build-client` / `client-src` | 无 diff / 零改动 |
| 新发现的问题 | 见 §7（均为口径/文档瑕疵，不影响三件闭环，也非本轮改动引入） |

---

## 1. P2-1 · 总账逐场景相等 —— **闭环**

### 1.1 源码中的两处改动位置

**改动一：`appendLines()` 返回 `reported` 标志**（`host/log-archive.js`）

- `host/log-archive.js:692` —— 关闭/已失败句柄的拒绝：
  `return { accepted: 0, rejected: lines.length, reported: false };`
- `host/log-archive.js:704` —— 「目标消失」分支，紧跟在 `this.#reportFailure(... 'logs/target-missing')` 之后：
  `return { accepted: 0, rejected: lines.length, reported: true };`
- `host/log-archive.js:721-735` —— 队列溢出分支：`let reported = false;`，
  仅当**首次**触发溢出（`!this.#queueOverflowed`）时置 `reported = true` 并 `onFailure({ code: 'logs/queue-overflow', lostLines: ... })`；
  之后的批次仍是 `reported: false`。

**改动二：会话侧不再重复累加**（`host/serial-session.js`）

- `host/serial-session.js:1239` —— `reported = result?.reported === true;`
- `host/serial-session.js:1250` —— `if (reported) return;`（在 `#persistLines` 里，`rejected <= 0` 早退之后）

**改动三：`notePersistFailure` 基数改成 `max`**（`host/serial-session.js`）

- `host/serial-session.js:463` —— `if (count > this.#persistRejectedLines) this.#persistRejectedLines = count;`
  （注释写明：写入器报来的 `lostLines` 是累计权威值，相加会把同一批算两遍）

### 1.2 实跑命令

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
node .p2verify\p2verify.mjs <repoRoot> <scratchDir>
```

脚本 `deliverables/evidence/log-persist-p2verify.mjs` 为本轮**独立编写**（与开发者 `log-persist-evidence4.mjs` 不同源），
用真实 `SerialSession` + `SerialLogArchive` + 假串口，自带断言。

### 1.3 场景 A：目标消失（原始数字）

```
写入器（删目录前）：linesAccepted=2 linesPersisted=2 linesLost=0
session.rejectedLines = 1
writer.linesLost      = 1
session.droppedLines  = 1
writer.linesRejected  = 1  writer.linesAccepted=2 writer.linesPersisted=2
[PASS] session.rejectedLines === 1
[PASS] writer.linesLost === 1
[PASS] 两侧相等 — 1 vs 1
[PASS] droppedLines === 1
```

与自报一致（自报 `1 / 1 / droppedLines=1`）。修复前为 `2 对 1`，本轮不再复现。

### 1.4 场景 B：队列溢出（原始数字）

脚本在**首批触发溢出后**又补灌 3 批，用于验证「溢出之后的后续批次由会话侧补记也仍然相等」：

```
灌了 39 批后：
session.rejectedLines = 84000
writer.linesLost      = 84000
writer.linesRejected  = 8000
writer.linesAccepted  = 76000  writer.linesPersisted=0
session.droppedLines  = 84000
[PASS] 首批触发溢出 — rejectedBatch=2000
[PASS] 两侧相等 — 84000 vs 84000
[PASS] 首批时两侧都是 78000 — 78000 / 78000
[PASS] 含后续批次时两侧仍相等（84000） — 84000 / 84000
```

`84000 = 78000 + 3 × 2000`；扣掉补灌的 3 批即开发者自报的 **78000 对 78000**，一致。
修复前 `78001 对 78000`（会话多出正好首批被拒的 2000 行里的第一行口径差）不再复现。

> 说明：本轮为了让「后续批次」也被覆盖，额外灌了 3 批，所以终值 84000。若只灌到首批溢出即停，两侧就是 78000。

### 1.5 结论

**闭环**。两处改动位置与报告描述一致；两个场景会话总账与写入器总账逐项相等，`droppedLines` 同数。

---

## 2. P2-2 · 超时 `details` 口径 —— **闭环**

### 2.1 源码改动位置

`host/log-archive.js:759-771`（`flush()` 超时分支）：

```js
const pendingLines = Math.max(0, this.#linesAccepted - this.#linesPersisted);
const linesLost = pendingLines + this.#linesRejected;
throw new SerialLogArchiveError(
  'logs/drain-timeout',
  `flush timed out after ${this.#drainTimeoutMs}ms with ${pendingLines} lines not yet written`,
  { drainTimeoutMs: this.#drainTimeoutMs, pendingLines, linesLost },
);
```

`queuedLines` 已从 `details` 中删除（全文检索 `queuedLines` 在 `host/` 下 0 命中）。

### 2.2 实跑原始数字

条件：写永不返回的 `fileSystem` 替身，`drainTimeoutMs=1000`，一次入队 3 行。

```
error.code = logs/drain-timeout
details = {"drainTimeoutMs":1000,"pendingLines":3,"linesLost":3}
Object.keys(details) = ["drainTimeoutMs","pendingLines","linesLost"]
实际耗时 = 1001 ms   writer.linesLost = 3
[PASS] pendingLines === 3
[PASS] linesLost === 3
[PASS] pendingLines === linesLost
[PASS] details.queuedLines === undefined
[PASS] details.drainTimeoutMs === 1000
[PASS] 键集合正好三个
[PASS] writer.linesLost === 3
```

与自报一致（自报 `{"drainTimeoutMs":1000,"pendingLines":3,"linesLost":3}`、耗时 1009 ms；本轮 1001 ms，同为 1000 ms 配置 + 约 1 ms 调度抖动）。

### 2.3 结论

**闭环**。`pendingLines === linesLost === 3`，`queuedLines` 为 `undefined`，键集合正好三项，耗时与配置的 1000 ms 吻合。

---

## 3. P2-3 · 小页不放大 —— **闭环**

### 3.1 源码改动位置

`host/log-archive.js:1863`（`#readPage` 的「一行比一页长」增长分支）：

```js
const index = more.indexOf(0x0a);   // 取第一个换行，正好一行（原为 lastIndexOf）
```

同函数上方 `host/log-archive.js:1848` 的 `window.lastIndexOf(0x0a)` 是**另一条**正常路径（页尾对齐），未被改动，属正确保留。

### 3.2 实跑原始数字

条件：`maxBytes=16`，两行文本各 200 B（含信封各 238 B）。

```
磁盘文件总字节 = 476  第 1 行 = 238 B  第 2 行 = 238 B
maxBytes=16 → 返回 238 B  nextOffsetBytes=238  eof=false  badLines=0
[PASS] 第一页 === 第一整行（逐字节） — 238 B
[PASS] 第一页 238 B
[PASS] nextOffsetBytes === 238
[PASS] 不是 64 KiB（< 1024） — 238 B
[PASS] 第一页 eof === false
第二页 → 238 B  eof=true
[PASS] 第二页 === 第二整行
[PASS] 第二页 238 B
[PASS] 第二页 eof === true
[PASS] maxBytes=1 也只返回一整行
```

与自报一致（自报 238 B / 238 / 第二页 238 B 且 `eof`）。约 64 KiB 的放大**不再出现**。
额外加的 `maxBytes=1` 边界也正确只返回一整行。

### 3.3 结论

**闭环**。

---

## 4. 回归与守门

### 4.1 `npm test` 与基线 `70933b5` 逐条同名对比

命令：`npm test`（= `node --test --test-isolation=none "test/*.test.mjs"`）

| 树 | tests | pass | fail |
|---|---|---|---|
| 本轮工作区 | **879** | 876 | **3** |
| 基线 `70933b5`（`git archive` 导出的干净树 + `node_modules` junction） | **849** | 845 | **4** |

失败逐条同名对比：

| 失败用例 | 工作区 | 基线 |
|---|---|---|
| `architecture: the documented L0 list matches the real core` | ✖ | ✖ |
| `locale metadata is complete in English and Chinese and points at the detail document` | ✖ | ✖ |
| `docs/DETAIL.md exists and states the read-only port-discovery scope and privacy boundary` | ✖ | ✖ |
| `每个被跟踪文本文件都被钉住（text + eol=lf），二进制被标成 binary` | ✔ | ✖（副本无 `.git` 的环境伪影） |

- 工作区 3 条失败**正好**是文档缺失与 locale `meta.detail` 指向，与基线逐条同名。
- 基线多出的第 4 条是「副本没有 `.git`」造成的环境伪影（`git archive` 导出的树无版本库），在工作树里是绿的，**不是代码差异**。
- `879 = 849 + 30`：新增 30 条用例，其中包含 P2 的三条。

### 4.2 新增用例 27→30 确实在跑

```
node --test --test-isolation=none test/log-persist.test.mjs
ℹ tests 30   ℹ pass 30   ℹ fail 0
```

三条 P2 用例在整包 `npm test` 输出里也确认执行且通过：

```
✔ 总账一致（P2-1）：首批被拒的行只算一次，会话与写入器逐场景相等
✔ flush 超时的 details（P2-2）：pendingLines 与真正记进 linesLost 的行数一致
✔ 小页（P2-3）：maxBytes 小于一行时只返回一整行，不放大到 64 KiB
```

### 4.3 变异 N19 / N20 / N21

脚本：`deliverables/evidence/log-persist-p2verify-mutations.ps1`（本轮自写）。
注入点先确认**存在且唯一**，只替换第一处，跑完在 `finally` 里写回原文，最后复算 SHA256。

| 变异 | 改法 | 结果 | 打红的用例 |
|---|---|---|---|
| N19 | `serial-session.js`：`if (reported) return;` → `void reported;` | **红**（30 跑 / 29 过 / 1 败） | `总账一致（P2-1）…`，断言 `2 !== 1` |
| N20 | `log-archive.js`：`{…pendingLines…}` → `{…queuedLines: this.#queue.length…}` | **红**（29/1） | `flush 超时的 details（P2-2）…`，`undefined !== 3` |
| N21 | `log-archive.js`：`more.indexOf(0x0a)` → `more.lastIndexOf(0x0a)` | **红**（29/1） | `小页（P2-3）…`，第一页返回了两行（第一页 ≠ 第一整行） |

**每条变异只打红它对应的那一条**，其余 29 条照常绿——说明三条用例各自精确钉住了自己的修复点，没有互相顶替。

源码哈希还原核对：

```
BEFORE:
  host/log-archive.js   = 585C58CF837DAA776311F2CE03D055FB18F3CDBA97C6D24721D6FC3A76C28C0A
  host/serial-session.js = 4E33F6B89D4F13F66505132D7D79EBECAE7F73AB5885899355E25FBDC54B66DE
AFTER RESTORE:
  host/log-archive.js   = 585C58CF837DAA776311F2CE03D055FB18F3CDBA97C6D24721D6FC3A76C28C0A  same=True
  host/serial-session.js = 4E33F6B89D4F13F66505132D7D79EBECAE7F73AB5885899355E25FBDC54B66DE  same=True
ALL_RESTORED = True
```

> 关于「36 条全红」：本轮按任务只亲自跑 N19/N20/N21（3/3 红，结论成立）。上一轮的 33 条不在本轮复核范围内，**本轮不为其背书**。

### 4.4 已闭环五件回归（逐条一句实测证据）

1. **设置默认值** —— 实例 getter 实测 `{retentionDays:3, fsyncIntervalMs:1000, maxProjectBytes:2147483648, compressOnClose:true, pruneIntervalMs:3600000}`，
   空环境 `resolveLogArchiveSettings({})` 另得 `drainTimeoutMs:5000`，六项与要求**逐项相等**（`drainTimeoutMs` 无实例 getter，用空环境解析值 + 回归 3 的实测耗时双重佐证）。
2. **prune/read 的 projectKey 作用域** —— RPC 侧 7 种调用（无上下文 prune/read、伪造 `projectKey` prune/read、resolver 推不出、`dshSessionId` 推不出项目）
   全部 `ok:false / session/scope-required`，且目标项目目录文件列表前后一致（`scope-1 → scope-1`），**原封不动**。
3. **close/flush 排空超时** —— `close()` 在写永不返回时仍触发 `onFailure({code:'logs/drain-timeout', lostLines:2})`，
   `stats().drainTimedOut === true`，耗时 1005 ms（配置 1000 ms），**有界**。
4. **写队列硬上限** —— 灌到 8 MiB 上限后 `linesRejected = 82000 > 0`，`logs/queue-overflow` 告警**只发 1 次**；
   告警快照 `lostLines=80000` + 之后被拒的 80000 行 = 当前 `linesLost=160000`，账对得上。
5. **坏行分页** —— 同一份 20 好行 + 2 坏行的文件，未压缩路径与压缩路径（`lines.ndjson.gz` + 索引）分页读出
   **1690 B 对 1690 B 逐字节相等**，`badLines` 两侧同为 2。

### 4.5 `build-client` 与 `client-src`

```
node scripts/build-client.mjs  →  client.js generated regions already up to date
git status --short client.js client-src   →  （空，无 diff）
git diff --stat -- client-src             →  （空，零改动）
```

### 4.6 真实 `logs` 目录

所有写盘实验只在 `%TEMP%`（被沙箱拒写后改在）工作区临时目录 `.p2verify/scratch` 进行。
结束核对：`Test-Path <repo>\logs` → **False**（开工时亦为 False），真实 `logs` 未被创建或改动。

---

## 5. 契约冻结核对

- 两条 RPC 名字与参数：`logs/prune`、`logs/read` 未变（`host/rpc.js` 本轮无新增改动）。
- `lines.ndjson` 落盘格式：实测行仍为 `{"t":...,"s":"rx","x":"...\n"}` 每行一条 + 结尾换行，未变。
- 三个默认值（保留天数 3 / fsync 1000 ms / 单项目容量 2 GiB）逐项实测相等，未变。

---

## 6. 未修改仓库源码

除变异脚本**临时**改写并在 `finally` 中写回（已用 SHA256 核对还原一致）外，未对仓库源码做任何持久修改。
工作区临时目录 `.p2verify/` 为本轮实验产物，交付完成后应删除（未删，留给复核者复跑；不影响 `npm test` 与构建）。

---

## 7. 新发现的问题（不修，只报）

以下均**不影响三件闭环**，也**不是本轮 P2 改动引入**，属口径/文档瑕疵，建议下一轮处理：

1. **`Archive.settings` 不存在，`drainTimeoutMs` 无实例 getter。**
   `SerialLogArchive` 只暴露 `retentionDays / fsyncIntervalMs / compressOnClose / maxProjectBytes / pruneIntervalMs` 五个 getter，
   没有 `settings` / `getSettings`，也读不到 `drainTimeoutMs`。若验收要求「设置默认值」六项能从实例直接读到，
   现在只能靠 `resolveLogArchiveSettings()` + 行为测试间接确认。属**可观测性缺口**，非功能缺陷。

2. **`queue-overflow` 告警里的 `lostLines` 是快照，不是当前总账。**
   `appendLines()` 首次溢出时上报 `lostLines = 已收下未写 + 累计被拒`，此后不再上报（符合「只告警一次」），
   但**写入器随后仍在继续拒行**，所以「告警里的 lostLines」与「最终 `stats().linesLost`」必然不等
   （本轮实测 `80000` vs `160000`）。这不是 bug，但报告/界面若把告警值当总账会读错。建议在告警文案里标明「截至此刻」。

3. **`MIN_DRAIN_TIMEOUT_MS = 1000`，传更小的值会被静默钳到 1000。**
   验收里若想用 500 ms 快速造超时，实际会等 1000 ms。属预期行为，但值得在文档写明。

4. **收尾压缩只在 `archive.closeSession(sessionId)` 触发，直接 `writer.close()` 不压缩。**
   本轮第一次跑坏行分页回归时因此拿到两条都未压缩的路径（`.gz` 没产出），改用 `closeSession()` 后才正确。
   这是**正常设计**，但 `SessionLogWriter.close()` 与 `Archive.closeSession()` 的职责差异没有文档说明，容易被误用。

5. **`redCount` 统计口径提醒（对后续变异脚本）。**
   若用 `-match '^✖ '` 统计红条，`✔` 用例行末尾的失败详情里也可能含 `✖`，会把通过行误计成红。
   本轮的变异脚本已改为 `StartsWith('✖')`，统计结果 1 fail / 29 pass 与 `ℹ fail` 一致。

---

## 8. 证据文件清单

均在 `deliverables/evidence/`：

| 文件 | 内容 |
|---|---|
| `log-persist-p2verify.mjs` | 本轮独立实测脚本（47 条断言，与开发者 evidence4 不同源） |
| `log-persist-p2verify-output.txt` | 脚本完整输出（三件 P2 + 五件回归，47/47 通过） |
| `log-persist-p2verify-mutations.ps1` | N19/N20/N21 变异脚本（含哈希还原核对） |
| `log-persist-p2verify-mutations-results.txt` | 变异结果（3 红，各只打红对应一条，`ALL_RESTORED = True`） |
| `log-persist-p2verify-npm-test.txt` | 工作区 `npm test` 完整输出（879 / 876 / 3） |
| `log-persist-p2verify-baseline-70933b5.txt` | 基线 `70933b5` 干净树 `npm test` 完整输出（849 / 845 / 4） |

## 9. 复跑方式

```powershell
cd C:\Users\Administrator\orca\workspaces\dsh-io-workbench\log-persist
node .p2verify\p2verify.mjs (Get-Location).Path (Join-Path (Get-Location).Path '.p2verify\scratch')   # 47/47
powershell -NoProfile -ExecutionPolicy Bypass -File .p2verify\mutate.ps1                             # N19/N20/N21 3 红
node --test --test-isolation=none test/log-persist.test.mjs                                          # 30 / 30
npm test                                                                                             # 879 / 3
```
