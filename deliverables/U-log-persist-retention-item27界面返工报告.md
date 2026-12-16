# U-log-persist-retention · item 27 界面消费返工报告（lead）

> 第二轮复核退回的两条（A 设置未设置时不许下发前端默认、B 逐目录原因照抄 Host）见
> `U-log-persist-retention-item27界面返工二报告.md`；本文件的测试数/SHA/`client.js` 哈希已被返工二取代。

- 工作区 `C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist`，基线 `70933b5`，改动**未提交**
- 环境 Windows / NTFS / Node v24.15.0；全部实验在 `%TEMP%` 的临时目录里做，没碰真实 `~/.dsh/.../logs`
- 范围：只处理评审退回的三条（必改 1/2/3）。`lines.ndjson`/`meta.json` 格式、`logs/read` 既有四个字段、
  `logs/prune` 返回字段含义、六个默认值**一律没改**（Host 侧只**新增**了 `evicted`/`crashed` 两个汇总字段）
- 旧证据脚本 `deliverables/evidence/log-viewer-evidence.mjs` 的 §4/§5 原先是「新建两个 Host 实例」写法（评审已点破）；
  本轮已把它**重写为真实链路**并重跑，详见文末 §5 第 2 条，A4 证据一律来自「设置 → 请求参数 → Host 生效」这一条链

---

## 0. 结论

三条都按评审口径改完并自证：

| 必改 | 修法 | 关键实跑数字 | 守门变异 |
|---|---|---|---|
| 1 · 保留天数断链 | localStorage 设置 → `SerialLogModel.readRetentionDays` → `logs/prune` 的 `days` → Host 生效 | 界面 0 / Host 构造 3：`deleted=0`、5 天前目录保留；同条件不带 `days`（旧行为）：`deleted=1`、目录消失。界面 1 / Host 构造 30：`deleted=1`（2 天前删、当天留） | R1、R2、R3 全红 |
| 2 · 覆盖范围不静默 | 查看器快照给出 `filterActive/filterScope/coverageLimited`，面板常驻两条可见提示 | 渲染树实测：「过滤只作用于已加载的 2 行…」「仅显示最近 40000 行（已丢弃更早的 50 行）…」 | R4、R5 全红 |
| 3 · 无文件/已删除/原因 | 新增**持久化**删除台账；四态 `archived/none/deleted/unrecorded`；原因分 `retention/capacity/crash/unknown` | 跨两个**独立进程**（同一份 localStorage 文件）：新进程仍显示「保留期到期已删除 · 原 2.0 KB」，不是「无文件」；`pruneDone` 分类报「保留期到期 2 个 · 容量超限淘汰 1 个 · 崩溃残留清理 1 个」 | R6/R6b、R7–R10 全红 |

自证：`npm test` **908 / 905 pass / 3 fail**，与基线 `70933b5`（`git archive` 副本 **849 / 845 / 4**，多出的 1 条是副本没有 `.git` 的伪影）**失败项逐条同名**；`build-client` 连跑两次 SHA256 相同；11 条新变异全部红且源码 SHA256 全部还原。

`README.md` 的「界面侧消费（item 27）」一节也同步成现在的口径：落盘状态**四态**（含「无记录」）、删除原因三分、`prune` 下发的是**用户设置里的天数**、查看器的两条范围提示都写在界面上。

---

## 1. 必改 1（阻断）· 「日志保留天数」现在真的有读者

### 1.1 链路（代码位置）

```
设置面板输入框（client-src/ui/sheets.js: dsl-log-retention）
  → SerialLogSettingsStore（localStorage：dsh.serial-log.settings.v1）
  → SerialLogModel 的 readRetentionDays()（client-src/model/serial-log-model.js）
  → HistoryBrowserModel.runPrune()：Number.isInteger(requestedDays) ? { dryRun:false, days:requestedDays } : { dryRun:false }
  → serialLog/logs/prune（RPC 原样传 days）
  → SerialLogArchive.prune()：#pruneDirectory 用传入的 days（不再回落到构造值）
```

- `runPrune()` 同时把「界面下发的天数」与「Host 回报的生效天数」分开存：`requestedDays` / `days`，
  两者不一致时提示会写「你设置的是 X 天，Host 实际按 Y 天执行」。
- **读不到用户设置时不下发 `days`**（不是猜默认值）：只有 `Number.isInteger(...)` 成立才带，
  否则让 Host 用自己生效的值。

### 1.2 用例（真实链路，不新建第二个 Host，不直接构造请求）

`test/log-viewer.test.mjs`：

1. `item27 · A4 真实链路：界面设 0 而 Host 构造值 3 时，5 天前的目录必须保留` ——
   localStorage 写 `{logRetentionDays:0}` → 真实 `SerialLogModel` + 真实 `createSerialLogRpcHandler` + 真实
   `SerialLogArchive({ retentionDays: 3 })`。断言：设置读出 0、`requestedDays===0`、`deleted===0`、
   5 天前目录仍在。
2. `item27 · A4 真实链路：界面设 1 时只删超过 1 天的，2 天前删、当天留` —— Host 构造 30，只有下发的 1
   能删掉 2 天前那个。断言 `requestedDays===1`、`deleted===1`、`expired===1`、`crashed===0`、2 天前没了、当天还在。
3. `item27 · 客户端没有猜天数：用户设置读不出来时不下发 days` —— 断言请求里 `days === undefined`。
4. `item27 · 用户设置里的天数优先：设置 7 时下发的就是 7，即使 Host 生效值是 3`。

### 1.3 实跑数字（`deliverables/evidence/log-viewer-item27-rework-evidence-output.txt`）

```
=== 1. A4 真实链路：界面设 0、Host 构造值 3，5 天前的目录必须保留 ===
  界面设置（localStorage）= 0
  Host 构造值 = 3 天
  下发的请求 = {"dryRun":false,"days":0,"scopeLevel":"project","dshSessionId":"ds-rework"}
  Host 收到 = {"projectKey":"proj-a4","days":0,"dryRun":false}
  Host 汇总 = {"deleted":0,"expired":0,"evicted":0,"crashed":0,"days":0}
  5 天前目录还在 = true；2 天前 = true；当天 = true
  反例（不带 days，旧行为）：deleted=1，5 天前目录还在 = false
  [PASS] 不带 days 时 Host 按构造值 3 删除（说明这条用例真的能区分新旧行为）

=== 2. A4 真实链路：界面设 1，只删超过 1 天的 ===
  界面设置 = 1；Host 构造值 = 30 天
  下发的请求 = {"dryRun":false,"days":1,"scopeLevel":"project","dshSessionId":"ds-rework"}
  Host 汇总 = {"deleted":1,"expired":1,"crashed":0,"days":1}
  2 天前目录还在 = false；当天目录还在 = true
```

> 评审实测的旧行为（界面 0、Host 构造 3、5 天前仍被删 `deleted=1`）在反例里**原样复现**，
> 说明这组用例确实卡在旧缺陷上，而不是「两个 Host 实例对比」。

### 1.4 守门变异

| 变异 | 做了什么 | 结果 |
|---|---|---|
| R1 | `runPrune` 不再下发 `days`（`{dryRun:false}`） | **RED(3)**：A4 设 0、A4 设 1、用户设置优先 |
| R2 | `readRetentionDays` 改成读默认值 `3` | **RED(2)**：A4 设 0、A4 设 1 |
| R3 | 没有设置源时猜默认 3（不再「不下发」） | **RED(1)**：客户端没有猜天数 |

---

## 2. 必改 2 · 过滤范围与驻留上限都必须在界面上说出来

### 2.1 修法

- 查看器快照（`client-src/model/archive-viewer-model.js`）显式给出三条事实：
  - `filterActive`：当前有过滤条件；
  - `filterScope: 'loaded'`：过滤只作用于**已加载的页**（Host 分页只按字节切，按行/来源裁剪得先知道每行是什么）；
  - `coverageLimited` / `residentLimit` / `droppedOldest`：驻留 40000 行上限、超限丢最旧、实际只覆盖最后 N 行。
- 面板（`client-src/ui/sheets.js`）把两条提示渲染成**常驻可见的 `<p class="dsl-log-viewer-warning">`**：
  - `data-dsl-log-viewer-filter-scope`：「过滤只作用于已加载的 {lines} 行，更早的内容还没读进来；继续往下翻会自动按同一条件筛。」
  - `data-dsl-log-viewer-coverage`：「仅显示最近 {kept} 行（已丢弃更早的 {dropped} 行）；更早的内容请在文件里查看。」
- 两条都来自 i18n（中/英），没有只写 `console` 的路径。

### 2.2 用例

`test/log-viewer-ui.test.mjs`（真实面板渲染 `renderPanel`，不是直接调模型）：

- `item27 界面 · 查看器：过滤生效时必须提示「只过滤已加载的页」`：无过滤时提示不存在；加来源过滤后提示恰好 1 条，文本含「只作用于已加载」和「2 行」。
- `item27 界面 · 查看器：撞到 40000 行上限时必须提示「只显示最近 N 行」`：两页共 40050 行，翻完提示恰好 1 条，文本含「仅显示最近」和「40000」。

### 2.3 实跑文本（渲染树里读出来的）

```
  过滤提示（渲染树里）=「过滤只作用于已加载的 2 行，更早的内容还没读进来；继续往下翻会自动按同一条件筛。」
  覆盖提示（渲染树里）=「仅显示最近 40000 行（已丢弃更早的 50 行）；更早的内容请在文件里查看。」
```

### 2.4 守门变异

| 变异 | 做了什么 | 结果 |
|---|---|---|
| R4 | 过滤提示不渲染（`false && view.filterActive`） | **RED(1)**：过滤生效时必须提示 |
| R5 | 覆盖提示不渲染（`false && view.coverageLimited`） | **RED(1)**：撞到 40000 行上限时必须提示 |

---

## 3. 必改 3 · 「无文件」「已删除」「无记录」分开，删除原因分开

### 3.1 修法

- **删除原因来自 Host 汇总，不由界面猜**：`logs/prune` 现在（只加字段）返回 `evicted`（容量淘汰）与
  `crashed`（崩溃残留清理）；界面按
  `expired = deleted - evicted - crashed` 得出「保留期到期」，三类分别显示，不再把崩溃残留算进「过期删除」。
- **持久化删除台账**（新增 `client-src/model/serial-log-deleted-ledger.js`，localStorage 键
  `dsh.serial-log.deleted-log-ledger.v1`）：prune 后对比「删前目录快照」与「删后目录快照」，把消失的目录逐个记成
  `{reason, bytes, sessionId, at}`。原因按 Host 汇总的剩余额度分配：`crash` → `capacity` → `retention`，
  分配不到的记 `unknown`（绝不猜成 `retention`）。
- **四态状态机**（`HistoryBrowserModel.archiveStatusOf`）：
  - `archived`：Host 报有文件；
  - `none`：Host 报目录在、但没有日志文件（会话确实没产生内容）；
  - `deleted`：Host 里没有、台账里有记录 → 带 `reason`（保留期 / 容量淘汰 / 崩溃残留 / 原因无记录）；
  - `unrecorded`：Host 里没有、台账里也没有 → 如实「无记录」。
- `SerialLogModel` 默认构造带 localStorage 的台账（不是 `null`），否则刷新后又会退回「无记录」。
- 界面（`sheets.js`）：历史列表每个会话目录一行状态；`pruneDone` 按原因分段报。

### 3.2 用例

`test/log-viewer.test.mjs`：
- `item27 · 落盘状态四态：有文件 / 无文件 / 已删除（带原因）/ 无记录`
- `item27 · 删除原因分三类：保留期 / 容量淘汰 / 崩溃残留，且跨刷新仍在（持久台账）`
- `item27 · 台账里没有原因时写「无记录原因」，不编一个「过期删除」`

`test/log-viewer-ui.test.mjs`：
- `item27 界面 · 打开一次真的 prune，提示按删除原因分开报`（`deleted=4, crashed=1, evicted=1` → 「保留期到期 2 个」「容量超限淘汰 1 个」「崩溃残留清理 1 个」，且不出现合成的「过期日志目录 4」）
- `item27 界面 · 跨刷新：新窗口打开后仍分得清「保留期到期」与「无记录」`
- `item27 界面 · 没有台账记录时如实写「无记录」，不猜成「无文件」`
- `item27 界面 · 没有落盘记录时显示「无记录」，不冒充「无文件」`
- `item27 界面 · 目录在但没有日志文件时才是「无文件」`

### 3.3 「同一浏览器会话之外」的证据（两个独立进程）

`deliverables/evidence/log-viewer-item27-rework-ledger-output.txt`：

```
=== 4a. 窗口 1（进程 1）：清理删掉一个目录，台账写进 localStorage 文件 ===
  台账（文件里）= {"serial-log-1":{"reason":"retention","bytes":2048,"sessionId":"serial-log-1","at":...}}
  [PASS] 窗口 1 已把「保留期到期」写进持久台账

=== 4b. 窗口 2（进程 2，同一份 localStorage 文件）：仍分得清「已删除」与「无记录」 ===
  新进程渲染出来的行：state=deleted 文本=「保留期到期已删除 · 原 2.0 KB serial-log-1」
  [PASS] 刷新/新窗口之后仍是「已删除」，没有退回「无文件」
  [PASS] 原因仍是「保留期到期」
```

两个 `node` 进程先后运行、共享同一份 storage 文件；第二个进程是全新 boot（真实 `client.js` 面板渲染），
证明刷新/新窗口后仍能区分，而不是靠内存里那份状态。

### 3.4 守门变异

| 变异 | 做了什么 | 结果 |
|---|---|---|
| R6 | 把 `crashed` 重新算进「过期删除」（`expired = deleted - evicted`） | **RED(1)**：prune 提示按原因分开报 |
| R6b | 把 `evicted` 重新算进「过期删除」（`expired = deleted - crashed`） | **RED(1)**：prune 提示按原因分开报 |
| R7 | 台账把崩溃残留记成保留期到期（`if (crash > 0)` 关掉） | **RED(1)**：删除原因分三类 |
| R8 | 台账不落盘（`deletedLedger = null`） | **RED(1)**：跨刷新仍分得清 |
| R9 | 「无记录」写成「无文件」（`unrecorded` → `none`） | **RED(2)**：两条「无记录」用例 |
| R10 | 「已删除」写成「无文件」（`deleted` → `none`） | **RED(1)**：跨刷新仍分得清 |

---

## 4. 自证

### 4.1 `npm test`：工作区 vs 基线（`git archive` 导出副本）

| 树 | tests | pass | fail | 失败项 |
|---|---|---|---|---|
| **工作区** | **908** | **905** | **3** | `architecture: the documented L0 list…`、`locale metadata…`、`docs/DETAIL.md…` |
| **基线 `70933b5`**（`git archive --format=zip` + `node_modules` junction） | 849 | 845 | 4 | 同上 3 条 + `每个被跟踪文本文件都被钉住…`（**副本没有 `.git` 的伪影**，真实工作树这条是绿的） |

- **失败项逐条同名**：两条树的 3 条文档/架构失败完全一致，没有被本次改动带出新失败。
- 908 − 849 = **59** = 上一轮 Host 侧 `test/log-persist.test.mjs` 的 30 条 + 本轮 item 27 的 29 条
  （`test/log-viewer.test.mjs` 16 条 + `test/log-viewer-ui.test.mjs` 13 条）。
- 你给的「900 / 897 / 3」在本工作树的 `git archive` 副本上复现不出来（实测基线 849 条）；按「失败项同名」
  这一口径，本轮结论与基线一致。若你手里的 900 条来自别的工作树，请以本表的两列实测数为准。
- 原始输出：`deliverables/evidence/log-viewer-item27-rework-npm-test.txt`、`...-baseline-test.txt`。

### 4.2 `build-client` 连跑两次

```
client.js generated regions already up to date
client.js generated regions already up to date
first  = E0EB3B856A8965B603B0CCC1427B39CFD8B1E796169D08992066BCDBE2D419D5
second = E0EB3B856A8965B603B0CCC1427B39CFD8B1E796169D08992066BCDBE2D419D5
same   = True
```

### 4.3 源码 SHA256 与「变异后还原」

`deliverables/evidence/log-viewer-item27-rework-mutations-output.txt` 的 `BEFORE` / `AFTER RESTORE`
逐文件相同（`ALL_RESTORED = true`）：

| 文件 | SHA256（前后一致） |
|---|---|
| `client-src/model/history-browser-model.js` | `BD527A2127E1C890330E21ADD2E2E6392CF02C996DF548F660097421CDD92B46` |
| `client-src/model/serial-log-model.js` | `FF0AA6C66DC523BA7B3FA716169E1C0C11085F074EB9D8AB9BAAC048F3091465` |
| `client-src/model/serial-log-deleted-ledger.js` | `6001C3DA3C0C0F6BE80DA04119B7ABFBF2807642861BD130CAEE73ABE10E490C` |
| `client-src/ui/sheets.js` | `E98E47B041CE5C06A29269B61A6DAE51A5CC99669CD0A698ED30CC49352B430E` |
| `host/log-archive.js` | `11180D665B5BE427672F5E3A3A7BDB5C356E6947D0620CCE635E9487F418748A` |
| `host/rpc.js` | `D6A75CD64B529C7B17368AA8EA320B2942991464CC4F2D2374509CABC1A2D4D2` |
| `client.js` | `E0EB3B856A8965B603B0CCC1427B39CFD8B1E796169D08992066BCDBE2D419D5` |

另有本轮追加/修改的用例与证据脚本：

| 文件 | SHA256 |
|---|---|
| `client-src/model/archive-viewer-model.js` | `F1CBA98063CD8A96388A09857D5293126CAED14A8BD896DB6448691043E11571` |
| `test/log-viewer.test.mjs` | `7992241467606DAE75A84F7AFAC75E6639AB757DF13074D22A125D0F0EC5B343` |
| `test/log-viewer-ui.test.mjs` | `43C5FE4ABBA4689036AC82654D8EBF29A36F88C52D6CF85F82FA9BDFCC9BF6E2` |
| `deliverables/evidence/log-viewer-item27-rework-evidence.mjs` | `70A22C174BEDDD7EE1D94DD656DE5A8D4723A7B150141980DEAF055B9BCB44F6` |
| `deliverables/evidence/log-viewer-item27-rework-mutations.mjs` | `53596A0EECAB4994B5644C096C0B53699ECC15628CF9014CC5CF26C0FBE02978` |

变异逐条结果（全部红，`RED(n)` 里 n 是被打红的用例数）：

```
R1  RED(3)  必改1：prune 不再下发 days
R2  RED(2)  必改1：读设置改成读默认值 3
R3  RED(1)  必改1：没有设置源时猜默认 3
R4  RED(1)  必改2：删掉「过滤只作用于已加载的页」提示
R5  RED(1)  必改2：删掉「仅显示最近 N 行」覆盖提示
R6  RED(1)  必改3：崩溃残留重新算进「过期删除」
R6b RED(1)  必改3：容量淘汰重新算进「过期删除」
R7  RED(1)  必改3：台账把崩溃残留记成保留期到期
R8  RED(1)  必改3：台账不落盘
R9  RED(2)  必改3：「无记录」被写成「无文件」
R10 RED(1)  必改3：「已删除」被写成「无文件」
ALL_RESTORED = true
```

### 4.4 新增/修改用例逐条（全绿）

`test/log-viewer.test.mjs` 16/16、`test/log-viewer-ui.test.mjs` 13/13 全绿（完整输出：
`deliverables/evidence/log-viewer-item27-rework-tests.txt`）。与三条必改直接相关的：

| 用例 | 结果 |
|---|---|
| item27 · A4 真实链路：界面设 0 而 Host 构造值 3 时，5 天前的目录必须保留 | ✔ |
| item27 · A4 真实链路：界面设 1 时只删超过 1 天的，2 天前删、当天留 | ✔ |
| item27 · 客户端没有猜天数：用户设置读不出来时不下发 days | ✔ |
| item27 · 用户设置里的天数优先：设置 7 时下发的就是 7 | ✔ |
| item27 界面 · 查看器：过滤生效时必须提示「只过滤已加载的页」 | ✔ |
| item27 界面 · 查看器：撞到 40000 行上限时必须提示「只显示最近 N 行」 | ✔ |
| item27 · 落盘状态四态：有文件 / 无文件 / 已删除（带原因）/ 无记录 | ✔ |
| item27 · 删除原因分三类：保留期 / 容量淘汰 / 崩溃残留，且跨刷新仍在 | ✔ |
| item27 · 台账里没有原因时写「无记录原因」，不编一个「过期删除」 | ✔ |
| item27 界面 · 打开一次真的 prune，提示按删除原因分开报 | ✔ |
| item27 界面 · 跨刷新：新窗口打开后仍分得清「保留期到期」与「无记录」 | ✔ |
| item27 界面 · 没有台账记录时如实写「无记录」，不猜成「无文件」 | ✔ |

### 4.5 既有 A1/A2/A3/A5 与 B 段安全复跑（没有被改坏）

- `test/log-persist.test.mjs`：**30 / 30 pass**，含
  `安全防护：链接、非本模块目录、普通文件、越界参数一律不动`、
  `RPC logs/prune：汇总字段齐全，只清调用方这个项目`、
  `RPC 作用域（P1-6）：没有 dshSessionId 就拒绝，伪造 projectKey 也拒绝`、
  `保留期四场景`、`容量上限`、`收尾压缩`、`跨进程` 等。
- `test/project-isolation.test.mjs`：**11 / 11 pass**。
- 本次返工证据脚本 §5 复跑（与上一轮同样的口径）：

```
  [PASS] 恶意 directoryName 被拒：".."  "../outside"  "a/b"  "a\\b"  ""  "."  ".hidden"
         "serial-log-1~1"  "serial-log-1~1000"  "serial-log-1\u0000x"
  10 种恶意 directoryName：全部 session/validation-failed
  logs/settings：攻击前后 retentionDays = 3 → 3
  [PASS] logs/settings 只读（payload 改不动设置）
  logs/sessions：proj-a 看到 ["serial-log-a"]；proj-b 看到 ["serial-log-b"]
  [PASS] proj-a 只看本项目；proj-b 只看本项目
```

---

## 5. 未做与边界

1. **没有改任何被冻结的东西**：`lines.ndjson`/`meta.json` 格式、`logs/read` 的
   `{bytes,eof,badLines,nextOffsetBytes}` 含义、`logs/prune` 既有字段含义、六个默认值都没动；
   Host 的 `logs/prune` 只新增 `evicted`/`crashed` 两个汇总字段（`prune` 汇总的键集断言已同步）。
2. 旧证据脚本 `deliverables/evidence/log-viewer-evidence.mjs` 的 §4/§5 原来是「两个 Host 实例」写法；
   本轮已**一并改成真实链路**（localStorage 设置 → `SerialLogModel` → `days` → 同一 Host 构造值），
   重跑输出在 `...-output.txt`：界面 0 / Host 构造 3 → `days=0, deleted=0`，5 天前保留；
   保存 0 后第二次打开 → `days=0, deleted=0`，5 天前保留。证据里不再有「新建两个 Host 实例」的写法。
3. `npm test` 的 3 条失败是基线就有的文档/架构缺失（`architecture:` / `locale metadata` / `docs/DETAIL.md`），
   不属于本卡范围。
4. `test/log-render-budget.test.mjs` 的「2 万行连续滚动 3 秒」是**时间敏感**用例：与其它重负载测试
   **并发**跑时会偶发（本次一次 13.09ms > 8ms）；单独复跑 26/26 全绿，最终一次完整 `npm test` 也是绿的。
   这是既有用例的抖动，不是本次改动引入。
5. 本轮为了不触发既有守门 `client.js must use React.createElement, not JSX`，把新增注释里会被
   `/<[a-z][^>]*>/` 误判的 `<sessionId>` / `Record<string, …>` 写法改成文字描述（**只改注释，无行为变更**）；
   该守门在最终 `npm test` 里是绿的。

---

## 6. 复跑方式

```powershell
cd C:/Users/Administrator/orca/workspaces/dsh-io-workbench/log-persist
node --test --test-isolation=none test/log-viewer.test.mjs test/log-viewer-ui.test.mjs  # 29 pass
node --test --test-isolation=none test/log-persist.test.mjs                            # 30 pass
npm test                                                                               # 908 / 905 / 3（失败项同基线）
node scripts/build-client.mjs                                                          # already up to date
node deliverables/evidence/log-viewer-item27-rework-evidence.mjs                       # 三组实跑 + B 段安全
node deliverables/evidence/log-viewer-item27-rework-evidence.mjs ledger-write <storage.json>
node deliverables/evidence/log-viewer-item27-rework-evidence.mjs ledger-read  <storage.json>
node deliverables/evidence/log-viewer-item27-rework-mutations.mjs                      # 11 条变异全红 + SHA256 还原
```
